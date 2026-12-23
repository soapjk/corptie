import { SessionCleanup, safePlanReason } from "./sessionCleanup.mjs";
import { deletionDirectoryIdentity } from "../runtime/taskDeletionRecovery.mjs";
import {redactInlineSecrets} from "../utils/providerRawMetadata.mjs";
import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import {asyncSome,asyncFilter} from "../utils/asyncCollections.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { canInspectInterruptedDeletion, isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { readSessionCleanupReason } from "../domain/sessionActivityPolicy.mjs";
import { assertGitBindingCurrent, assertTaskWorktree, gitTargetError, sameGitBinding } from "../runtime/projectGitTarget.mjs";

const FORCEABLE_RISKS = new Set(["UNCOMMITTED_CHANGES", "UNTRACKED_FILES", "NOT_MERGED_INTO_MAIN", "NOT_DELIVERED_TO_PARENT"]);
const WORKTREE_ONLY_BLOCKERS = new Set(["MAIN_WORKTREE", "PROJECT_MAINTENANCE_WORKTREE", "SHARED_WITH_ACTIVE_TASK", "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "WORKTREE_LOCKED"]);
const ARTIFACT_DISPOSITIONS = new Set(["delete", "project", "retain"]);

export class TaskDeletionService {
  constructor(options = {}) {
    this.store = options.store;
    this.inspectWorktree = options.inspectWorktree;
    this.removeWorktree = options.removeWorktree;
    this.deleteSession = options.deleteSession;
    this.pendingSessionErasures = options.pendingSessionErasures;
    this.handleArtifacts = options.handleArtifacts;
    this.authorize = options.authorize;
    this.onChanged = options.onChanged ?? (() => {});
    this.stopSession = options.stopSession;
    this.cancelStartup = options.cancelStartup;
    this.cancelIntegration = options.cancelIntegration;
    this.cleanupExecutionSpaces = options.cleanupExecutionSpaces;
    this.prepareChildDelivery = options.prepareChildDelivery;
    this.requestUserConfirmation = options.requestUserConfirmation;
    this.backgroundProject = options.backgroundProject;
    this.quick = new SessionCleanup(this);
    this.canEraseSession = options.canEraseSession;
    this.inFlight = new Map();
    this.waitingOn = new Map();
    if (!this.store || typeof this.store.finalizeWorkerSessionDeletion !== "function"
      || typeof this.store.listWorkerSessionDeletionBlockingAssociations !== "function"
      || typeof this.store.listSessionsByWorkerSession !== "function") {
      throw new TypeError("TaskDeletionService requires a Store with deletion support.");
    }
    if (typeof this.authorize !== "function") {
      throw new TypeError("TaskDeletionService requires authorize().");
    }
    for (const method of ["inspectWorktree", "removeWorktree", "deleteSession", "handleArtifacts"]) {
      if (typeof this[method] !== "function") throw new TypeError(`TaskDeletionService requires ${method}().`);
    }
  }

  async stopChildExecution(workerSessionId) {
    const child = await this.store.getWorkerSession(workerSessionId);
    const parent = child?.parent_logical_session_id && await this.store.getWorkerSession(child.parent_logical_session_id);
    if (!parent || child.id !== workerSessionId || parent.id !== child.parent_logical_session_id
        || parent.project_id !== child.project_id) throw scopeChanged();
    const sessions = await this.store.listSessionsByWorkerSession(workerSessionId);
    assertOwnedSessions(child, sessions);
    await this.cancelStartup?.(workerSessionId);
    await this.backgroundProject?.cancelWakeups(workerSessionId);
    for (const session of sessions) {
      if (!this.stopSession) throw coded("CHILD_STOP_UNAVAILABLE", "缺少子会话停止能力。", 503);
      await this.stopSession(session.id);
    }
  }

  async stopIntegrationConflictSession(job) {
    const owner = job.details.conflictResolution ?? job.details.conflictAutomation;
    if (!owner?.workerSessionId || !owner.sessionId) return;
    const task = await this.store.getWorkerSession(owner.workerSessionId);
    if (!ownsConflictSession(task,job,owner)) return;
    const session = await this.store.getSession(owner.sessionId);
    if (!session || (session.workerSessionId ?? session.worker_session_id) !== task.id) return;
    await this.stopSession(session.id);
  }

  async requestConflictCleanup(job) {
    const owner = job.details.conflictAutomation;
    if (job.status !== "completed" || !owner?.workerSessionId || !owner.sessionId || !owner.workspaceId) return { preserved: true };
    const task = await this.store.getWorkerSession(owner.workerSessionId);
    if (!task) {
      const prior=await this.store.getWorkerSessionDeletionOperationByKey(owner.workerSessionId,"conflict-cleanup:"+job.id);
      if (prior?.state==="succeeded" && prior.workerSessionId===owner.workerSessionId) return prior;
      return {preserved:true};
    }
    if (!ownsConflictSession(task,job,owner)) return { preserved: true };
    const actor = {type:"conflict_cleanup",id:job.id};
    let accepted;
    try {
      accepted = await this.request(owner.workerSessionId, {idempotencyKey:"conflict-cleanup:"+job.id,
        deleteWorktree:true,artifactDisposition:"delete",stopRunning:false},actor);
    } catch (error) {
      if (error.code === "CONFLICT_SESSION_CONTINUED") return { preserved: true };
      throw error;
    }
    const operation = ["queued","running"].includes(accepted.operation.state)
      ? await this.#schedule(accepted.operation.operationId) : accepted.operation;
    if (operation.state !== "succeeded") throw coded(operation.errorCode ?? "TASK_DELETE_INCOMPLETE",
      operation.errorMessage ?? "专用冲突会话清理尚未完成。",409);
    return operation;
  }

  async requestFailedStartupCleanup(operation) {
    const allocation = operation.allocation_json && JSON.parse(operation.allocation_json);
    const result = JSON.parse(operation.compensation_result_json ?? "{}");
    // A failed external allocation without a recorded target needs inspection.
    if (!allocation && operation.state !== "failed_compensated") return;
    const deleteWorktree = allocation?.reused === false && !result.completedSteps?.includes("worktree_removed");
    return this.request(operation.worker_session_id, {
      deleteWorktree, artifactDisposition: "retain", idempotencyKey: operation.startup_operation_id
    }, { type: "startup_cleanup", id: operation.startup_operation_id });
  }

  async deleteFailedStartupSession(sessionId, actor, expected = null) {
    const session = await this.store.getSession(sessionId);
    const key = `discard-startup:${sessionId}`;
    // After a lost response the reservation may already be retired. Only
    // the matching persisted deletion can resume or confirm that operation.
    const prior = !session && expected && await this.store.getWorkerSessionDeletionOperationByKey(expected.workerSessionId, key);
    if (!prior && (!session?.awaitingStartupBinding || session.status !== "failed" || !session.workerSessionId)) {
      throw coded("SESSION_NOT_READY", "会话尚未准备好，请刷新启动状态。", 409);
    }
    const workerSessionId = session?.workerSessionId ?? prior.workerSessionId;
    if (expected && (expected.workerSessionId !== workerSessionId || expected.projectId !== (session?.projectId ?? prior?.input.reservation?.projectId))) {
      throw coded("TASK_DELETE_SCOPE_INVALID", "删除目标已变更，请重新检查。", 409);
    }
    const { operation } = await this.request(workerSessionId, {
      deleteWorktree: false, deleteAssociatedWorkerSessions: false, artifactDisposition: "retain", idempotencyKey: key
    }, { ...actor, selectedReservationId: sessionId, selectedStartupId: expected?.startupOperationId });
    const result = ["queued", "running"].includes(operation.state)
      ? await this.#schedule(operation.operationId) : operation;
    if (result.state !== "succeeded") {
      throw coded(result.errorCode ?? "TASK_DELETE_FAILED", result.errorMessage ?? "会话清理未完成。", 409);
    }
    return { ok: true, deleted: true, sessionId, providerDeleted: false };
  }

  async requestAfterChildDelivery(operation) {
    if (operation.phase !== "cleanup" || !operation.progress.codeDelivered || !operation.progress.artifactsDelivered) {
      if (!this.prepareChildDelivery) throw coded("CAPABILITY_UNAVAILABLE", "自动交付服务尚未装配。", 503);
      operation = await this.prepareChildDelivery(operation.operationId);
      if (operation.phase !== "cleanup" || !operation.progress.codeDelivered || !operation.progress.artifactsDelivered) {
        return { accepted: true, pendingDelivery: true, deliveryOperationId: operation.operationId, operation: null };
      }
    }
    if (operation.snapshot?.version >= 2) (await this.stageChildArtifacts(operation));
    return (await this.request(operation.workerSessionId,{mode:"safe",deleteWorktree:!operation.progress.preserveStartup,artifactDisposition:"retain",stopRunning:true,cancelStartup:true,cancelIntegration:true,
      idempotencyKey:`child-delivery:${operation.operationId}:cleanup:${operation.progress.cleanupAttempt ?? 0}`},
    {type:"child_delivery",id:operation.operationId}));
  }

  async startCleanSession(actor, requestId, item, plan, authenticate, release) {
    const reason = safePlanReason(plan);
    if (reason) throw coded(reason, "需保留任务会话。", 409);
    if (!await this.canEraseSession?.(item.sessionId, item.providers)) throw coded("PROVIDER_UNAVAILABLE", "无法安全清理会话。", 409);
    const target = await this.#target(item.workerSessionId, plan);
    if (target.worktreeId) {
      target.directoryIdentity = await deletionDirectoryIdentity(target.path);
      if (!target.directoryIdentity) throw coded("WORKTREE_UNAVAILABLE", "工作区不可访问。", 409);
    }
    authenticate();
    const operation = await this.store.claimSessionCleanupItem(actor, requestId, item, target);
    this.quick.authorizations.set(operation.operationId,{authenticate, release});
    const scheduled = this.#schedule(operation.operationId)
      .finally(() => this.quick.authorizations.delete(operation.operationId));
    this.onChanged("WorkerSessionChanged", {action:"deletion-started", entity:{id:item.workerSessionId}, operation});
    return scheduled;
  }

  async request(workerSessionId, input = {}, actor = null) {
    if (actor?.type === "parent_session") {
      if (!this.requestUserConfirmation) throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "直接删除必须先由用户点击确认。", 409);
      return this.requestUserConfirmation(workerSessionId, input, actor);
    }
    return (await this.#admit(workerSessionId, input, actor));
  }

  async inspectParentDiscard(workerSessionId, input, actor) {
    const plans = [], seen = new Set(), pending = [workerSessionId];
    while (pending.length) {
      const id = pending.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const plan = await this.inspect(id, actor);
      plans.push(plan);
      pending.push(...(plan.childWorkerSessionIds ?? []), ...(input.deleteAssociatedWorkerSessions ? plan.associatedWorkerSessionIds ?? [] : []));
    }
    return { plan: plans[0], requiresConfirmation: plans.some(parentDiscardRisk) };
  }

  async requestDeliveredChild(workerSessionId, input, actor) {
    if (actor?.type !== "parent_session") throw coded("TASK_DELETE_FORBIDDEN", "需要父会话的清理权限。", 403);
    if ((await this.inspectParentDiscard(workerSessionId, input, actor)).requiresConfirmation) return (await this.request(workerSessionId, input, actor));
    return (await this.#admit(workerSessionId, input, actor));
  }

  async #admit(workerSessionId, input, actor) {
    let requestedKey = String(input.idempotencyKey ?? "").trim();
    const selectedSession = actor?.selectedSessionId ? {
      id: actor.selectedSessionId, logicalSessionId: actor.selectedLogicalSessionId, projectId: actor.selectedProjectId
    } : null;
    const failedRow = (await this.store.readFailedWorkerSessionDeletion(workerSessionId));
    const failed = failedRow && (await this.store.getWorkerSessionDeletionOperation(failedRow.operation_id));
    if (failed?.retryable && failed.input.actor?.type === actor?.type && failed.input.actor?.id === actor?.id) {
      const sameOptions = ["mode", "deleteWorktree", "artifactDisposition", "acknowledgeDataLoss", "stopRunning", "cancelStartup", "deleteAssociatedWorkerSessions", "cancelIntegration"]
        .every(field => input[field] === undefined || input[field] === failed.input[field]);
      if (sameOptions) requestedKey = failed.idempotencyKey;
      else if (failed.result?.cleanup?.removalStarted || failed.result?.cleanup?.worktreeRemoved) {
        throw coded("TASK_DELETE_IDEMPOTENCY_CONFLICT", "清理已开始，请沿原删除选项继续，不能更改资源处理范围。", 409);
      }
    }
    if (requestedKey) {
      const replay = (await this.store.getWorkerSessionDeletionOperationByKey(workerSessionId, requestedKey));
      if (replay) {
        if (replay.input.actor?.type !== actor?.type || replay.input.actor?.id !== actor?.id)
          throw coded("TASK_DELETE_FORBIDDEN", "只有原请求方可以恢复删除。", 403);
        if (selectedSession && (selectedSession.logicalSessionId !== workerSessionId
            || !replay.input.target?.sessionIds?.includes(selectedSession.id))) throw scopeChanged();
        if (actor?.selectedReservationId && (replay.input.reservation?.sessionId !== actor.selectedReservationId
            || actor.selectedStartupId && replay.input.reservation?.startupOperationId !== actor.selectedStartupId)) {
          throw coded("TASK_DELETE_SCOPE_INVALID", "原删除操作与所选会话不匹配。", 409);
        }
        if (replay.state === "queued" && replay.input.actor?.type === actor?.type && replay.input.actor?.id === actor?.id) {
          this.#schedule(replay.operationId);
        }
        if (replay.state !== "failed" || !replay.retryable) return { accepted: true, operation: replay, idempotentReplay: true };
        const original = replay.input;
        // Resume the saved intent, never adopt new disposal options under an old key.
        for (const field of ["mode", "deleteWorktree", "artifactDisposition", "acknowledgeDataLoss", "stopRunning", "cancelStartup", "deleteAssociatedWorkerSessions", "cancelIntegration"]) {
          if (input[field] !== undefined && input[field] !== original[field]) {
            throw coded("TASK_DELETE_IDEMPOTENCY_CONFLICT", "Deletion options changed; use a new request key.", 409);
          }
        }
        await this.inFlight.get(replay.operationId);
        const plan = await this.#inspectForAdmission(workerSessionId, actor, replay.operationId, original.deleteWorktree);
        this.#assertDeletionAllowed(plan, original, true);
        const operation = (await this.store.beginAuthorizedWorkerSessionDeletion(workerSessionId, original, requestedKey, { retryFailed: true, selectedSession }));
        if (["queued", "running"].includes(operation.state)) this.#schedule(operation.operationId);
        return { accepted: true, operation, idempotentReplay: true };
      }
    }
    const plan = await this.#inspectForAdmission(workerSessionId, actor, null, input.deleteWorktree);
    const reservation = plan.inspection?.reservation;
    if (actor?.selectedReservationId && (reservation?.sessionId !== actor.selectedReservationId
        || actor.selectedStartupId && reservation?.startupOperationId !== actor.selectedStartupId)) {
      throw coded("TASK_DELETE_SCOPE_INVALID", "无法确认这是启动失败的空会话，请刷新启动状态。", 409);
    }
    if (actor?.type !== "startup_cleanup") this.#assertDeletionAllowed(plan, { ...input, actor }, true);
    const operation = (await this.store.beginAuthorizedWorkerSessionDeletion(
      workerSessionId,
      { mode: mayDiscard(input, actor) ? "force" : "safe", deleteWorktree: input.deleteWorktree !== false,
        artifactDisposition: input.artifactDisposition ?? "delete", acknowledgeDataLoss: input.acknowledgeDataLoss === true,
        stopRunning: input.stopRunning === true, cancelStartup: input.cancelStartup === true,
        deleteAssociatedWorkerSessions: input.deleteAssociatedWorkerSessions === true, cancelIntegration: input.cancelIntegration === true,
        actor: { type: actor?.type, id: actor?.id },
        ...(reservation && { reservation, deleteWorktree: false, deleteAssociatedWorkerSessions: false, artifactDisposition: "retain" }),
        resumeCleanup: plan.inspection?.pendingCleanup ?? null,
        target: (await this.#target(workerSessionId, plan)) },
      requestedKey || `task-delete:${randomUUID()}`, { selectedSession }
    ));
    if (operation.state === "queued" || operation.state === "running") this.#schedule(operation.operationId);
    this.onChanged("WorkerSessionChanged", {
      action: "deletion-started",
      entity: (await this.store.getWorkerSession(workerSessionId)),
      operation
    });
    return { accepted: true, operation, idempotentReplay: false };
  }

  async #inspectForAdmission(workerSessionId,actor,operationId,deleteWorktree) {
    const plan=await this.inspect(workerSessionId,actor,operationId,deleteWorktree);
    if (actor?.type!=="conflict_cleanup" || !deleteWorktree || plan.blockers.length!==1 ||
        plan.blockers[0].code!=="TASK_BACKGROUND_WORK_RUNNING" || !plan.worktree?.path || parentDiscardRisk(plan) ||
        plan.childWorkerSessionIds.length || plan.associatedWorkerSessionIds.length || !this.backgroundProject?.releaseManaged) return plan;
    // Closing an idle, verified Provider connection can let its helpers exit.
    // The adapter must establish ownership again. Never signal cwd matches.
    const task=await this.store.getWorkerSession(workerSessionId);
    if (!task || await this.authorize({actor,task,operation:"delete"})!==true) throw scopeChanged();
    const released=await this.backgroundProject.releaseManaged(workerSessionId,plan.worktree.path);
    if (!released?.length) return plan;
    const fresh=await this.inspect(workerSessionId,actor,operationId,deleteWorktree);
    if (fresh.worktree?.worktreeId!==plan.worktree.worktreeId || fresh.worktree?.headOid!==plan.worktree.headOid)
      throw scopeChanged();
    return fresh;
  }

  async getOperation(operationId) {
    const operation = (await this.store.getWorkerSessionDeletionOperation(operationId));
    if (!operation) throw coded("TASK_DELETE_OPERATION_NOT_FOUND", "Task deletion operation was not found.", 404);
    return operation;
  }

  async recoverInterruptedDeletions() {
    // Delivery-owned deletions resume only after Artifact/Git recovery and
    // revalidation by their coordinator, never as independent startup work.
    const operations = (await this.store.listRecoverableWorkerSessionDeletionOperations()).filter(operation => operation.input?.actor?.type !== "child_delivery");
    for (const operation of operations) this.#schedule(operation.operationId, operation);
    if (this.store.listPendingSessionCleanups) await this.quick.resume();
    return operations.length;
  }

  async resumeChildDeliveryDeletion(operationId, deliveryId, { retryFailed = false } = {}) {
    const operation = (await this.getOperation(operationId));
    if (operation.input?.actor?.type !== "child_delivery" || operation.input.actor.id !== deliveryId) {
      throw coded("TASK_DELETE_FORBIDDEN", "Deletion is not owned by this delivery.", 403);
    }
    if (retryFailed && operation.state === "failed" && operation.retryable) {
      const replay = await this.#admit(operation.workerSessionId, {...operation.input, idempotencyKey:operation.idempotencyKey}, operation.input.actor);
      if (replay.operation.operationId !== operationId) throw coded("TASK_DELETE_STATE_CONFLICT", "清理作业已变化。", 409);
    }
    return this.#schedule(operationId);
  }

  #schedule(operationId, startup = null) {
    if (this.inFlight.has(operationId)) return this.inFlight.get(operationId);
    const promise = this.#drive(operationId, startup).catch(async error=>{
      if(!isWorkspaceOutcomeUnknown(error))throw error;
      try{return await this.store.holdWorkerSessionDeletionOutcome(operationId,redactInlineSecrets(String(error.message || error.code)).slice(0,800));}catch{return await this.getOperation(operationId);}
    }).finally(() => this.inFlight.delete(operationId));
    promise.catch(error => console.warn("[task-deletion-schedule]", operationId, error));
    this.inFlight.set(operationId, promise);
    return promise;
  }

  async #inspectInterruptedPass(operation) {
    // Inspect the actual Git checkout and the session scope outside the writer.
    // An old force confirmation must never authorize automatic deletion here.
    const plan = await this.inspect(operation.workerSessionId, operation.input.actor, operation.operationId);
    if (plan.status !== "safe" || plan.inspection?.status !== "available" || plan.recoveryAvailable
        || !plan.worktree || plan.worktree.isMain || plan.worktree.dirty || !plan.worktree.mergedIntoMain
        || plan.childWorkerSessionIds?.length || plan.associatedWorkerSessionIds?.length) return null;
    const target = await this.#target(operation.workerSessionId, plan);
    if (operation.input.quickCleanup) target.directoryIdentity = await deletionDirectoryIdentity(target.path);
    return target;
  }

  async #drive(operationId, startup) {
    let operation = (await this.getOperation(operationId));
    if (["succeeded", "failed"].includes(operation.state)) return operation;
    if (startup && (startup.updatedAt !== operation.updatedAt || startup.attempt !== operation.attempt)) return operation;
    let inspection = null;
    if (startup && canInspectInterruptedDeletion(operation)) {
      // Even if inspection fails, a recovery cannot start a new destructive pass.
      const target = await this.#inspectInterruptedPass(operation).catch(error => {
        console.warn("[task-deletion-inspection]", { operationId, code: error.code ?? "INSPECTION_FAILED" });
        return null;
      });
      inspection = { updatedAt: operation.updatedAt, attempt: operation.attempt, target };
    }
    let effect;
    for (let attempt = 0; ; attempt++) {
      try {
        effect = await this.store.claimWorkerSessionDeletionPass(operationId, inspection);
        break;
      } catch (error) {
        if (error.code !== "STORE_QUEUE_TIMEOUT" || error.outcome !== "not_submitted") throw error;
        if (attempt < 2) {
          await delay(250 * (attempt + 1));
          continue;
        }
        if (inspection) throw workspaceOutcomeUnknown("无法确认上一次清理的执行状态。", error);
        const message = "领取清理作业时写队列连续超时，可重试清理。";
        operation = await this.store.updateWorkerSessionDeletionOperation(operationId, {
          state: "failed", stage: operation.stage, errorCode: error.code, errorMessage: message,
          retryable: true, completedAt: new Date().toISOString()
        });
        await this.store.markWorkerSessionDeletion(operation.workerSessionId, "delete_failed", message);
        this.onChanged("WorkerSessionChanged", { action: "deletion-failed", entity: await this.store.getWorkerSession(operation.workerSessionId), operation });
        return operation;
      }
    }
    if (effect.settled) {
      if (effect.settled.state === "failed") this.onChanged("WorkerSessionChanged", {
        action: "deletion-failed", entity: await this.store.getWorkerSession(operation.workerSessionId), operation: effect.settled
      });
      return effect.settled;
    }
    operation = (await this.store.updateWorkerSessionDeletionOperation(operationId, {
      state: "running",
      stage: effect.resumeStage ?? "cleanup",
      startedAt: operation.startedAt ?? new Date().toISOString(),
      attempt: operation.state === "running" ? operation.attempt + 1 : operation.attempt
    }));
    try {
      const result = effect.resumeStage
        ? await this.#cleanup(operation.workerSessionId, operation.input, operation.input.actor, operation.operationId, null, effect.resumeStage)
        : await this.delete(operation.workerSessionId, operation.input, operation.input.actor, operation.operationId);
      operation = (await this.store.settleWorkerSessionDeletionPass(effect, {
        state: "succeeded",
        stage: "completed",
        result,
        errorCode: null,
        errorMessage: null,
        retryable: false,
        completedAt: new Date().toISOString()
      }));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      console.warn("[task-deletion]", JSON.stringify({ operationId, workerSessionId: operation.workerSessionId,
        stage: error?.stage ?? (await this.getOperation(operationId)).stage, attempt: operation.attempt,
        code: error?.code ?? "TASK_DELETE_FAILED" }));
      const retained = operation.input.quickCleanup && !effect.resumeStage && (await this.getOperation(operationId)).stage === "cleanup";
      if (!retained && await this.store.getWorkerSession(operation.workerSessionId)) {
        await this.store.markWorkerSessionDeletion(operation.workerSessionId, "delete_failed", actionableFailure(error));
      }
      operation = (await this.store.settleWorkerSessionDeletionPass(effect, {
        state: "failed",
        stage: retained ? "retained" : error?.code === "TASK_DELETE_USER_CONFIRMATION_REQUIRED" ? "awaiting_user_confirmation" : error?.stage ?? (await this.getOperation(operationId)).stage ?? "cleanup",
        errorCode: error?.code ?? "TASK_DELETE_FAILED",
        errorMessage: actionableFailure(error),
        retryable: !retained && error.code !== "PROJECT_GIT_BINDING_CHANGED",
        completedAt: new Date().toISOString()
      }));
    }
    if (operation.errorCode === "TASK_DELETE_USER_CONFIRMATION_REQUIRED" && operation.input.actor?.type === "parent_session") {
      // Do not await a retry of this same in-flight operation if another
      // writer finishes delivery while the confirmation is being prepared.
      void this.request(operation.workerSessionId, { ...operation.input, idempotencyKey: operation.idempotencyKey }, operation.input.actor)
        .catch(error => console.warn("[task-deletion-confirmation]", error.code ?? error.message));
    }
    this.onChanged("WorkerSessionChanged", {
      action: operation.state === "succeeded" ? "deleted" : "deletion-failed",
      entity: (await this.store.getWorkerSession(operation.workerSessionId)) ?? { id: operation.workerSessionId },
      operation
    });
    return operation;
  }

  async inspect(workerSessionId, actor = null, operationId = null, deleteWorktree = true, preview = null) {
    const item = (await this.store.getWorkerSession(workerSessionId));
    if (!item) throw coded("TASK_NOT_FOUND", `Task not found: ${workerSessionId}`, 404);
    if (await this.authorize({ actor, task: item, operation: "delete" }) !== true) {
      throw coded("TASK_DELETE_FORBIDDEN", "You do not have permission to delete this Task.", 403);
    }
    const inspectConflict = actor?.type === "user" && Boolean(item.processing_source);
    const [associations, sessions, owningIntegrationJob] = await Promise.all([
      this.store.listWorkerSessionDeletionBlockingAssociations(workerSessionId, { inspectConflict }),
      this.store.listSessionsByWorkerSession(workerSessionId),
      this.store.getActiveWorktreeIntegrationJobForConflictWorkerSession?.(workerSessionId)
    ]);
    if (item.id !== workerSessionId) throw scopeChanged();
    assertOwnedSessions(item, sessions);
    if (actor?.selectedSessionId && (actor.selectedLogicalSessionId !== workerSessionId || actor.selectedProjectId !== item.project_id
        || actor.selectedSessionId !== item.legacy_session_id
        || !sessions.some(session => session.id === actor.selectedSessionId && session.projectId === item.project_id
          && session.logicalSessionId === actor.selectedLogicalSessionId))) {
      throw coded("TASK_DELETE_SCOPE_INVALID", "所选会话已不属于该任务。", 409);
    }
    const associatedSessionCount = sessions.length;
    const blockers = [];
    const busy = actor?.type !== "child_delivery" && await asyncSome(sessions, session => readSessionCleanupReason(this.store, session));
    if (inspectConflict && (busy || owningIntegrationJob || associations?.conflict?.active !== false)) {
      // Stopping a turn or discarding a worktree cannot end the owning merge.
      blockers.push({ code: "CONFLICT_PROCESSING_ACTIVE", message: "合并作业或会话仍在处理中，请等待结束后重新检查。" });
      return deletionPlan(item, { status: "none", worktree: null }, [], blockers, associatedSessionCount, associations);
    }
    if (busy) {
      blockers.push({ code: "SESSION_BUSY", message: "会话正在执行，可选择停止后删除。", action: "stopRunning" });
    }
    if (owningIntegrationJob) {
      blockers.push({
        code: "ACTIVE_WORKTREE_INTEGRATION_JOB",
        message: `集成作业 ${owningIntegrationJob.id}（${owningIntegrationJob.status}/${owningIntegrationJob.phase}）占用资源，可请求取消后重试。`,
        jobId: owningIntegrationJob.id, status: owningIntegrationJob.status, phase: owningIntegrationJob.phase,
        action: "cancelIntegration", canResolve: typeof this.cancelIntegration === "function"
      });
    }
    const currentOperation = operationId && (await this.store.getWorkerSessionDeletionOperation(operationId));
    const previousRow = !operationId && (await this.store.readPriorFailedWorkerSessionDeletion(workerSessionId));
    const previous = previousRow && (await this.store.getWorkerSessionDeletionOperation(previousRow.operation_id));
    const pending = currentOperation?.result?.cleanup ?? currentOperation?.input?.resumeCleanup ?? previous?.result?.cleanup;
    if (!item.deletion_worktree_removed_at && pending?.worktreeRemoved) {
      const target = (currentOperation ?? previous).input.target;
      if (target) {
        try {
          await assertTaskWorktree(this.store, target.repositoryId, target, item.project_id);
          await assertGitBindingCurrent(this.store, target.projectGitBinding);
        } catch (error) { blockers.push({ code: error.code, message: error.message }); }
        return deletionPlan(item, { status: "available", repositoryId: target.repositoryId, pendingCleanup: pending, recoveryTarget: target,
          worktree: { worktreeId: target.worktreeId, path: target.path, branchName: target.branchName,
            headOid: target.headOid, dirty: false, mergedIntoMain: true, sessions: [] } }, [], blockers, associatedSessionCount, associations);
      }
    }
    if (item.deletion_worktree_removed_at) {
      return deletionPlan(item, { status: "removed", worktree: null }, [], blockers, associatedSessionCount, associations);
    }
    const cleanupOperation = currentOperation ?? previous;
    const startupCleanup = actor?.type === "startup_cleanup";
    const conflictJob = actor?.type === "conflict_cleanup" ? await this.store.getWorktreeIntegrationJob(actor.id) : null;
    // The claim retires the placeholder. Never look up a guessed Git branch
    // for the resulting session-less Task, even after a process restart.
    const preserve = Boolean(cleanupOperation?.input.reservation && cleanupOperation.input.deleteWorktree === false)
      || (startupCleanup && (cleanupOperation?.input.deleteWorktree ?? deleteWorktree) === false)
      || actor?.type === "child_delivery" && await this.preservesUnboundStartup?.(workerSessionId,actor.id);
    const [activeStart, sandboxStart, inspection] = await Promise.all([
      this.store.readWorkerSessionActiveStartup(workerSessionId),
      this.store.readWorkerSessionActiveExecutionSpace(workerSessionId),
      preserve ? {status:"none",worktree:null} : this.inspectWorktree(workerSessionId, cleanupOperation, { task: item, sessions, failedStartupOnly: startupCleanup, conflictJob, cleanupPreview: !!preview })
    ]);
    if (activeStart || sandboxStart || item.creation_state === "pending") {
      blockers.push({ code: "START_IN_PROGRESS", message: "Task 正在启动，可选择中断启动后删除。", action: "cancelStartup" });
    }
    if (this.backgroundProject && inspection?.worktree?.path) {
      try {
        const background = await this.backgroundProject.inspect(workerSessionId, inspection.worktree.path, {preview});
        if (background.processes.length) blockers.push({ processes: background.processDetails ?? [], code: background.canStop ? "TASK_BACKGROUND_WORK_RUNNING" : "TASK_BACKGROUND_IDENTITY_UNPROVEN",
          message: `后台进程 ${background.processes.map(p => p.pid).join("、")} 仍使用工作区，${background.canStop ? "可选择停止后删除。" : "无法安全核验部分进程，请查看进程详情后重试。"}`,
          ...(background.canStop ? { action: "stopRunning", canResolve: true } : { canResolve: false }) });
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error; blockers.push({ code: error.code ?? "TASK_BACKGROUND_INSPECTION_FAILED", message: error.message }); }
    }
    const risks = contentRisks(inspection?.worktree);
    blockers.push(...hardBlockers(inspection).map(blocker => blocker.code === "ACTIVE_WORKTREE_INTEGRATION_JOB" && inspection.integrationJob
      ? { ...blocker, jobId: inspection.integrationJob.id, status: inspection.integrationJob.status, phase: inspection.integrationJob.phase,
          message: `集成作业 ${inspection.integrationJob.id}（${inspection.integrationJob.status}/${inspection.integrationJob.phase}）占用此 Worktree，可请求取消后重试。`,
          action: "cancelIntegration", canResolve: typeof this.cancelIntegration === "function" } : blocker));
    if (inspection.integrationJob && !blockers.some(b => b.jobId === inspection.integrationJob.id)) blockers.push({
      code: "ACTIVE_WORKTREE_INTEGRATION_JOB", jobId: inspection.integrationJob.id,
      status: inspection.integrationJob.status, phase: inspection.integrationJob.phase,
      message: `集成作业 ${inspection.integrationJob.id}（${inspection.integrationJob.status}/${inspection.integrationJob.phase}）占用此 Worktree。`,
      action: "cancelIntegration", canResolve: typeof this.cancelIntegration === "function"
    });
    const plan = deletionPlan(item, inspection, risks, blockers, associatedSessionCount, associations);
    if (actor?.type === "conflict_cleanup") {
      const owner = conflictJob?.details.conflictAutomation;
      const tree = inspection.worktree;
      const branch = owner?.workspaceBranch ?? conflictJob?.details.audit?.findLast(event =>
        event.event === "conflict_workspace_created" && event.worktreeId === owner?.workspaceId)?.branchName;
      if (!tree?.headOid || !branch || tree.branchName !== branch || tree.worktreeId !== owner?.workspaceId || tree.isMain) {
        blockers.push({code:"CONFLICT_CLEANUP_WORKTREE_CHANGED",message:"无法确认原冲突处理工作树和分支，已保留现场。"});
      } else if (tree.dirty || tree.isLocked || ["GIT_OPERATION_IN_PROGRESS","UNRESOLVED_CONFLICTS","WORKTREE_LOCKED"].includes(inspection.blocker)) {
        blockers.push({code:"CONFLICT_CLEANUP_WORKTREE_CHANGED",message:"冲突处理工作树有未提交修改、锁或未完成的 Git 操作，已保留现场。"});
      } else if (tree.mergedIntoMain !== true) {
        blockers.push({code:"CONFLICT_CLEANUP_WORKTREE_CHANGED",message:"无法确认合并目标已包含临时分支的最新提交，已保留现场。"});
      }
    }
    plan.childWorkerSessionIds = (await this.#children(workerSessionId));
    plan.associatedWorkerSessionIds = (await this.#associatedTasks(plan.worktree?.worktreeId, workerSessionId));
    if (plan.associatedWorkerSessionIds.length && !blockers.some(b => b.code === "SHARED_WITH_ACTIVE_TASK")) blockers.push({ code: "SHARED_WITH_ACTIVE_TASK", message: "可选择一并删除共用此 Worktree 的关联任务。", action: "deleteAssociatedWorkerSessions" });
    plan.status = blockers.length ? "blocked" : risks.length ? "risky" : "safe";
    return plan;
  }

  async #children(workerSessionId) {
    return ((await this.store.readDeletionChildWorkerSessions(workerSessionId)) ?? []).map(t => t.id);
  }

  async #associatedTasks(worktreeId, workerSessionId) {
    if (!worktreeId) return [];
    const ids = new Set(((await this.store.readDeletionWorktreeWorkerSessions(worktreeId)) ?? []).map(t => t.id));
    for (const route of (await this.store.listLogicalSessionsByWorkspaceId?.(worktreeId)) ?? []) ids.add(route.workerSessionId ?? (await this.store.getSession(route.legacySessionId))?.workerSessionId);
    return (await asyncFilter([...ids],async id => id && id !== workerSessionId && (await this.store.getWorkerSession(id))));
  }

  async #target(workerSessionId, plan) {
    if (plan.inspection?.recoveryTarget) {
      const target=plan.inspection.recoveryTarget;
      if (target.workerSessionId!==workerSessionId || target.projectId && target.projectId!==plan.projectId
          || target.parentWorkerSessionId!==plan.parentWorkerSessionId) throw scopeChanged();
      return target;
    }
    const task = (await this.store.getWorkerSession(workerSessionId));
    if (!task || task.id!==workerSessionId || task.project_id!==plan.projectId
        || (task.parent_logical_session_id ?? null)!==plan.parentWorkerSessionId) throw scopeChanged();
    const sessions = await this.store.listSessionsByWorkerSession(workerSessionId);
    assertOwnedSessions(task, sessions);
    const binding = (await this.store.getWorkerSessionDeliveryBinding?.(workerSessionId));
    return { version: 1, workerSessionId, projectId: task.project_id, parentWorkerSessionId: task.parent_logical_session_id ?? null,
      repositoryId: plan.inspection?.repositoryId ?? null,
      worktreeId: plan.worktree?.worktreeId ?? null, path: plan.worktree?.path ?? null,
      branchName: plan.worktree?.branchName ?? null, headOid: plan.inspection?.worktree?.headOid ?? null,
      statusSummary: plan.inspection?.worktree?.statusSummary ?? "",
      bindingRevision: binding?.binding_revision ?? null,
      ...(plan.inspection?.worktree?.projectGitBinding ? { projectGitBinding: plan.inspection.worktree.projectGitBinding } : {}),
      sessionIds: [...new Set([...sessions.map(s => s.id),
        ...(await this.pendingSessionErasures?.(workerSessionId) ?? []).map(row=>row.session_id)])].sort(),
      artifactIds: plan.artifacts.map(a => a.artifactId).sort() };
  }

  async delete(workerSessionId, input = {}, actor = null, operationId = null) {
    if (input.target && input.target.workerSessionId !== workerSessionId) throw scopeChanged();
    input = { ...input, actor };
    if (input.deleteWorktree !== false) await assertGitBindingCurrent(this.store, input.target?.projectGitBinding);
    if (input.quickCleanup) {
      const target = input.target;
      if (input.mode !== "safe" || input.acknowledgeDataLoss || input.artifactDisposition !== "retain"
          || input.deleteAssociatedWorkerSessions || input.stopRunning || input.cancelIntegration || input.cancelStartup
          || !operationId || target?.workerSessionId !== workerSessionId || target.sessionIds.length !== 1 || target.artifactIds.length
          || !!target.worktreeId !== input.deleteWorktree) throw coded("CLEANUP_SCOPE_CHANGED","清理范围已变化。",409);
      // No stopping, cascading or retargeting. The writer froze this precise
      // selection. The Git adapter revalidates the checkout before removal.
      const [current] = await this.store.readSessionCleanupCandidates(input.expected.projectId,[{workerSessionId}],"",operationId);
      if (!current || current.stamp !== input.expected.stamp || current.reason || current.sessionId !== target.sessionIds[0]
          || current.logicalSessionId !== input.expected.logicalSessionId || !await this.canEraseSession?.(current.sessionId,current.providers))
        throw coded(current?.reason ?? "CLEANUP_SCOPE_CHANGED", "会话内容或绑定已变化。",409);
      const plan = await this.inspect(workerSessionId,actor,operationId);
      const reason = safePlanReason(plan);
      if (reason || (plan.worktree?.worktreeId ?? null) !== target.worktreeId
          || !sameGitBinding(target.projectGitBinding,plan.inspection?.worktree?.projectGitBinding)
          || (plan.inspection?.worktree?.headOid ?? null) !== target.headOid) {
        throw coded(reason ?? "CLEANUP_SCOPE_CHANGED","检测到新的工作或资源变化，已保留。",409);
      }
      const authorization = this.quick.authorizations.get(operationId);
      if (actor?.id !== "user:local-macos" && !authorization) throw coded("DEVICE_AUTH_CHANGED","设备授权已过期。",403);
      authorization?.authenticate();
      return this.#cleanup(workerSessionId,input,actor,operationId,plan);
    }
    let plan = await this.inspect(workerSessionId, actor, operationId);
    const reviewedTarget = input.target ?? plan.inspection?.recoveryTarget ?? plan.inspection?.worktree;
    if (actor?.type === "parent_session" && (await this.inspectParentDiscard(workerSessionId, input, actor)).requiresConfirmation) throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "子任务有未合并修改，需要用户确认丢弃。", 409);
    this.#assertDeletionAllowed(plan, input, true);
    const original = await this.#target(workerSessionId,plan);
    if (input.target) assertSameTarget(input.target,original);
    const related = [...new Set([...(plan.childWorkerSessionIds ?? []),
      ...(input.deleteAssociatedWorkerSessions ? plan.associatedWorkerSessionIds ?? [] : [])])];
    if (input.reservation && related.length) throw scopeChanged();
    for (const id of related) {
      const child = await this.store.getWorkerSession(id);
      if (!child || child.project_id !== plan.projectId || await this.authorize({ actor, task: child, operation: "delete" }) !== true)
        throw coded("TASK_DELETE_FORBIDDEN", "无权删除关联会话。", 403);
    }
    // Freeze scheduling before asking a Provider/startup operation to stop.
    (await this.store.markWorkerSessionDeletion(workerSessionId, "deleting", null));
    await this.backgroundProject?.cancelWakeups(workerSessionId);
    if (input.cancelIntegration) {
      for (const blocker of plan.blockers.filter(b => b.code === "ACTIVE_WORKTREE_INTEGRATION_JOB")) {
        if (blocker.jobId && this.cancelIntegration) await this.cancelIntegration(blocker.jobId, { actor, workerSessionId });
      }
    }
    if (input.cancelStartup && this.cancelStartup) await this.cancelStartup(workerSessionId);
    if (actor?.type !== "child_delivery" && actor?.type !== "conflict_cleanup" && input.stopRunning && this.stopSession) {
      for (const session of (await this.store.listSessionsByWorkerSession(workerSessionId))) {
        if (!original.sessionIds.includes(session.id) || session.workerSessionId !== workerSessionId) throw scopeChanged();
        if (await readSessionCleanupReason(this.store, session)) await this.stopSession(session.id);
      }
    }
    if (input.deleteWorktree !== false && plan.worktree?.path) {
      await this.backgroundProject?.releaseManaged?.(workerSessionId, plan.worktree.path);
      if (actor?.type !== "conflict_cleanup" && input.stopRunning) await this.backgroundProject?.stop(workerSessionId, plan.worktree.path);
    }
    for (const id of related) {
      const task = await this.store.getWorkerSession(id);
      if (!task) continue;
      if (task.project_id!==plan.projectId || plan.childWorkerSessionIds?.includes(id)
          && task.parent_logical_session_id!==workerSessionId) throw scopeChanged();
      const binding = (await this.store.getWorkerSessionDeliveryBinding?.(id));
      const shared = binding ? binding.worktree_id === plan.worktree?.worktreeId
        : (await asyncSome((await this.store.listLogicalSessionsByWorkspaceId?.(plan.worktree?.worktreeId)) ?? [],async route =>
            (route.workerSessionId ?? (await this.store.getSession(route.legacySessionId))?.workerSessionId) === id));
      const accepted = await this.request(id, { ...input, deleteWorktree: shared ? false : input.deleteWorktree,
        deleteAssociatedWorkerSessions: false, idempotencyKey: `${operationId ?? workerSessionId}:cascade:${id}` }, actor);
      if (!accepted.operation) throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "关联子任务出现未合并修改，正在等待用户确认。", 409);
      const nextId = accepted.operation.operationId;
      if (operationId) {
        const seen = new Set([operationId]);
        let dependency = nextId;
        while (dependency) {
          if (seen.has(dependency)) throw coded("TASK_DELETE_IN_PROGRESS", `关联任务已有交叉删除作业 ${nextId}，请在该作业结算后重试。`, 409);
          seen.add(dependency); dependency = this.waitingOn.get(dependency);
        }
        this.waitingOn.set(operationId, nextId);
      }
      try { await this.#schedule(nextId); }
      finally { if (operationId) this.waitingOn.delete(operationId); }
      const result = (await this.getOperation(accepted.operation.operationId));
      if (result.state !== "succeeded") throw coded(result.errorCode ?? "TASK_DELETE_FAILED", result.errorMessage, 409);
    }
    plan = await this.inspect(workerSessionId, actor, operationId);
    if (actor?.type === "parent_session" && parentDiscardRisk(plan)) throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "清理前发现新的未合并修改，需要用户确认丢弃。", 409);
    this.#assertDeletionAllowed(plan, input);
    // Re-read the checkout after stopping work, without broadening the admitted target.
    const target = (await this.#target(workerSessionId, plan));
    assertSameTarget(original,target);
    if (input.deleteWorktree !== false && reviewedTarget?.worktreeId && target.worktreeId) {
      if (!sameGitBinding(reviewedTarget.projectGitBinding, target.projectGitBinding)) throw gitTargetError();
      await assertGitBindingCurrent(this.store, target.projectGitBinding);
    }
    input = { ...input, target };
    if(operationId) await this.store.recordWorkerSessionDeletionTarget(operationId,workerSessionId,input);
    return this.#cleanup(workerSessionId,input,actor,operationId,plan);
  }

  async #cleanup(workerSessionId,input,actor,operationId,plan,resumeStage = null) {
    const deleteWorktree = input.deleteWorktree !== false;
    const artifactDisposition = input.artifactDisposition ?? "delete";

    let cleanup = null;
    const deletedSessionIds = [];
    try {
      if (!resumeStage && deleteWorktree && (plan.worktree || (operationId && input.target?.worktreeId
        && !(await this.store.getWorkerSession(workerSessionId)).deletion_worktree_removed_at))) {
        cleanup = await this.removeWorktree({ workerSessionId, inspection: plan.inspection,
          force: mayDiscard(input, actor),
          operationId, target: input.target });
        (await this.store.markWorkerSessionWorktreeRemoved(workerSessionId));
      }
      if (input.quickCleanup) this.quick.authorizations.get(operationId)?.release?.();
      const ids = new Set(input.quickCleanup ? input.target.sessionIds : (await this.store.listSessionsByWorkerSession(workerSessionId)).map(session => session.id));
      if (!input.quickCleanup) for (const row of await this.pendingSessionErasures?.(workerSessionId) ?? []) ids.add(row.session_id);
      if (input.reservation && ids.size || [...ids].some(id => !input.target.sessionIds.includes(id))) throw scopeChanged();
      // The artifact binding is the public projection. Dispose it while that
      // projection still exists, before erasure detaches its session references.
      const task = input.quickCleanup ? null : await this.store.getWorkerSession(workerSessionId);
      // A delegated session derives its authority from the live primary
      // projection. Retire that projection last, including on a resumed pass.
      if (task?.legacy_session_id && ids.delete(task.legacy_session_id)) ids.add(task.legacy_session_id);
      if (operationId && !input.quickCleanup) await this.store.updateWorkerSessionDeletionOperation(operationId, { stage: "artifact_cleanup" });
      const artifactCleanup = input.quickCleanup ? {disposition:"retain",preserved:true} : await this.handleArtifacts({
        task, artifacts: plan.artifacts,
        disposition: artifactDisposition, operationId, actor
      });
      if (operationId && !resumeStage) await this.store.updateWorkerSessionDeletionOperation(operationId, { stage: "session_cleanup" });
      for (const id of ids) {
        if (resumeStage !== "finalizing") await this.deleteSession(id, {
          source: "task-deletion",
          ...(input.quickCleanup && {cleanupOperationId:operationId, resumeHistory:resumeStage === "session_cleanup"}),
          workerSessionId
        });
        deletedSessionIds.push(id);
      }
      if (!input.quickCleanup) await this.cleanupExecutionSpaces?.(workerSessionId, operationId);
      if (operationId && !input.quickCleanup) await this.store.updateWorkerSessionDeletionOperation(operationId, { stage: "finalizing" });
      const resources = {
        ...(await this.store.finalizeWorkerSessionDeletion(workerSessionId)),
        deletedSessionIds,
        artifactCleanup
      };
      this.onChanged("WorkerSessionChanged", { action: "deleted", entity: { id: workerSessionId } });
      return { ok: true, workerSessionId, cleanup, resources };
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (!input.quickCleanup && (await this.store.getWorkerSession(workerSessionId))) {
        (await this.store.markWorkerSessionDeletion(workerSessionId, "delete_failed", actionableFailure(error)));
      }
      throw coded(
        error?.code ?? "TASK_DELETE_FAILED",
        `删除未完成，已保留进度；请重新检查后继续清理：${actionableFailure(error)}`,
        error?.statusCode ?? 409
      );
    }
  }

  #assertDeletionAllowed(plan, input, preparing = false) {
    if (input.reservation && (plan.associatedSessionCount || plan.childWorkerSessionIds?.length || plan.artifacts.length
        || (plan.worktree && input.actor?.type !== "startup_cleanup"))) {
      throw coded("TASK_DELETE_SCOPE_INVALID", "清理范围已变化，请刷新启动状态。", 409);
    }
    if (!ARTIFACT_DISPOSITIONS.has(input.artifactDisposition ?? "delete")) throw coded("TASK_ARTIFACT_DISPOSITION_INVALID", "无效的 Artifact 处理方式。", 400);
    if (input.actor?.type === "startup_cleanup" && plan.childWorkerSessionIds.length) throw coded("TASK_HAS_CHILDREN", "创建失败的任务仍有关联子任务。", 409);
    if (input.actor?.type === "startup_cleanup" && input.deleteWorktree && plan.worktree &&
        !plan.inspection.pendingCleanup && (plan.worktree.dirty || !plan.inspection.unchangedStartupBranch)) {
      throw coded("STARTUP_WORKTREE_CHANGED", "创建失败的工作树含有修改或新增提交，已保留现场。", 409);
    }
    const blockers = plan.blockers.filter(blocker => {
      if (input.deleteWorktree === false && (WORKTREE_ONLY_BLOCKERS.has(blocker.code)
          || blocker.code === "TASK_BACKGROUND_WORK_RUNNING" || blocker.code === "TASK_BACKGROUND_IDENTITY_UNPROVEN")) return false;
      if (mayDiscard(input, input.actor) && ["GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "WORKTREE_LOCKED"].includes(blocker.code)) return false;
      if (preparing && input.cancelStartup && this.cancelStartup && plan.blockers.some(b => b.code === "START_IN_PROGRESS") && ["WORKTREE_UNAVAILABLE", "NO_WORKSPACE_ROUTE"].includes(blocker.code)) return false;
      if (preparing && blocker.code === "TASK_BACKGROUND_WORK_RUNNING" && blocker.canResolve && input.stopRunning && this.backgroundProject) return false;
      if (preparing && blocker.code === "SESSION_BUSY" && input.stopRunning && this.stopSession) return false;
      if (preparing && blocker.code === "START_IN_PROGRESS" && input.cancelStartup && this.cancelStartup) return false;
      if (preparing && blocker.code === "SHARED_WITH_ACTIVE_TASK" && input.deleteAssociatedWorkerSessions) return false;
      if (preparing && blocker.code === "ACTIVE_WORKTREE_INTEGRATION_JOB" && input.cancelIntegration && this.cancelIntegration && blocker.jobId) return false;
      return true;
    });
    if (blockers.length) throw coded(blockers[0].code, blockers[0].message, 409, { deletion: { ...plan, blockers } });
    if (input.deleteWorktree !== false && parentDiscardRisk(plan) && !mayDiscard(input,input.actor)
        && !(input.actor?.type === "startup_cleanup" && plan.inspection.unchangedStartupBranch && !plan.worktree?.dirty))
      throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "工作区还有未提交或未交付的修改，需明确确认丢弃。", 409);
  }

}

function mayDiscard(input, actor) {
  return isTaskDeletionUser(actor) && input.mode === "force" && input.acknowledgeDataLoss === true;
}

function ownsConflictSession(worker, job, owner) {
  return worker?.id === owner.workerSessionId && worker.processing_job_id === job.id && !worker.parent_logical_session_id
    && ["worktree_management","child_reclamation"].includes(worker.processing_source)
    && worker.legacy_session_id === owner.sessionId && !!owner.workspaceId && worker.active_workspace_id === owner.workspaceId;
}

function scopeChanged() {
  return coded("TASK_DELETE_SCOPE_INVALID", "会话或工作区绑定已变化，已保留当前数据。", 409);
}

function assertOwnedSessions(worker, sessions) {
  if (sessions.some(session => session.workerSessionId !== worker.id || session.projectId !== worker.project_id
      || session.id === worker.legacy_session_id && session.logicalSessionId && session.logicalSessionId !== worker.id))
    throw scopeChanged();
}

function assertSameTarget(original, current) {
  if (["workerSessionId","parentWorkerSessionId","bindingRevision"].some(key => current[key] !== original[key])
      || original.projectId && current.projectId !== original.projectId
      || current.worktreeId && ["worktreeId","repositoryId","path","branchName","headOid","statusSummary"]
        .some(key => (current[key] ?? null) !== (original[key] ?? null))
      || current.sessionIds.some(id => !original.sessionIds?.includes(id))
      || current.artifactIds.some(id => !original.artifactIds?.includes(id))) throw scopeChanged();
}

function parentDiscardRisk(plan) {
  return plan.worktree?.dirty === true || plan.risks.some(risk => FORCEABLE_RISKS.has(risk.code));
}

function deletionPlan(item, inspection, risks, blockers, associatedSessionCount, associations) {
  const artifacts = Array.isArray(associations?.artifacts) ? associations.artifacts : [];
  const cleanup = associations?.conflict?.cleanup;
  return {
    workerSessionId: item.id,
    ...(cleanup?.state === "blocked" && { conflictCleanup: cleanup }),
    projectId: item.project_id,
    parentWorkerSessionId: item.parent_logical_session_id ?? null,
    status: blockers.length > 0 ? "blocked" : (risks.length > 0 ? "risky" : "safe"),
    retryable: true,
    recoveryAvailable: Boolean(inspection?.pendingCleanup),
    associatedSessionCount,
    artifacts: artifacts.map((artifact) => ({
      artifactId: artifact.artifactId,
      title: artifact.title,
      visibility: artifact.visibility,
      status: artifact.status
    })),
    inspection,
    worktree: inspection?.worktree ? {
      worktreeId: inspection.worktree.worktreeId,
      path: inspection.worktree.canonicalPath || inspection.worktree.path,
      branchName: inspection.worktree.branchName,
      isMain: inspection.worktree.isMain === true,
      dirty: inspection.worktree.dirty === true,
      mergedIntoMain: inspection.worktree.mergedIntoMain === true,
      aheadOfMain: Number(inspection.worktree.aheadOfMain) || 0
    } : null,
    risks,
    blockers
  };
}

function contentRisks(worktree) {
  if (!worktree) return [];
  const lines = String(worktree.statusSummary ?? "").split(/\r?\n/).filter(Boolean);
  const untrackedFiles = lines.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3));
  const trackedChanges = lines.filter((line) => !line.startsWith("?? "));
  const risks = [];
  if (trackedChanges.length > 0) risks.push({ code: "UNCOMMITTED_CHANGES", message: "Worktree 存在未提交修改。", files: trackedChanges });
  if (untrackedFiles.length > 0) risks.push({ code: "UNTRACKED_FILES", message: "Worktree 存在未跟踪文件。", files: untrackedFiles });
  if ((worktree.deliveryComparison?.delivered ?? worktree.mergedIntoMain) !== true) risks.push({
    code: worktree.deliveryComparison ? "NOT_DELIVERED_TO_PARENT" : "NOT_MERGED_INTO_MAIN",
    message: worktree.deliveryComparison ? `子分支有 ${worktree.deliveryComparison.commitCount} 个独有提交尚未交付到父分支。`
      : `Worktree 有 ${Number(worktree.aheadOfMain) || 0} 个提交尚未合并到目标主分支。`,
    commitCount: worktree.deliveryComparison?.commitCount ?? (Number(worktree.aheadOfMain) || 0)
  });
  return risks;
}

function hardBlockers(inspection) {
  if (!inspection || ["none", "retired", "removed"].includes(inspection.status)) return [];
  const code = inspection.blocker;
  if (!code || FORCEABLE_RISKS.has(code) || code === "INTEGRATION_PENDING") return [];
  const messages = {
    MAIN_WORKTREE: "关联目录是目标主 Worktree，禁止删除共享主目录或主分支。",
    PROJECT_MAINTENANCE_WORKTREE: "关联目录或分支由项目长期维护，禁止作为任务工作树删除。",
    SESSION_BUSY: "关联 Session 仍在运行。请先等待或终止执行。",
    SHARED_WITH_ACTIVE_TASK: "该 Worktree 仍被其他 Task 使用，禁止删除共享资源。",
    WORKTREE_UNAVAILABLE: "关联 Worktree 当前不可访问。请恢复磁盘或修复 Git Worktree 后重试。",
    NO_WORKSPACE_ROUTE: "Task 的 Workspace 路由已失效，无法确认专属资源边界。",
    GIT_OPERATION_IN_PROGRESS: "该工作区仍有未完成的 Git 操作，请先安全完成或中止后重试。",
    UNRESOLVED_CONFLICTS: "该工作区仍有未解决的冲突，请先处理后重试。",
    WORKTREE_LOCKED: "该工作区已被 Git 锁定，请确认锁定原因后安全处理。",
    WORKTREE_BRANCH_AMBIGUOUS: "无法确定专属分支，不能安全确认删除范围。"
  };
  return [{ code, message: messages[code] ?? inspection.detail ?? "无法确认关联资源可安全删除。" }];
}

function coded(code, message, statusCode, extra = {}) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
}

function actionableFailure(error) {
  return String(error?.message ?? error ?? "未知错误").replace(/\s+/g, " ").trim().slice(0, 1000);
}
