import { SessionCleanup } from "./sessionCleanup.mjs";
import { deletionProcessKey } from "./taskDeletionBackgroundWork.mjs";
import { deletionDirectoryIdentity, directoryKey } from "../runtime/taskDeletionRecovery.mjs";
import {redactInlineSecrets} from "../utils/providerRawMetadata.mjs";
import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import {asyncSome} from "../utils/asyncCollections.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { canInspectInterruptedDeletion, cleanupPrimarySessionId, isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { readSessionCleanupReason } from "../domain/sessionActivityPolicy.mjs";
import { assertGitBindingCurrent, assertTaskWorktree } from "../runtime/projectGitTarget.mjs";

const FORCEABLE_RISKS = new Set(["UNCOMMITTED_CHANGES", "UNTRACKED_FILES", "NOT_MERGED_INTO_MAIN", "NOT_DELIVERED_TO_PARENT"]);
const WORKTREE_ONLY_BLOCKERS = new Set(["MAIN_WORKTREE", "PROJECT_MAINTENANCE_WORKTREE", "SHARED_WITH_ACTIVE_TASK", "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "WORKTREE_LOCKED"]);
const options = ["mode", "deleteWorktree", "artifactDisposition", "acknowledgeDataLoss", "stopRunning", "cancelStartup", "cancelIntegration"];
const PROCESS_BLOCKERS = new Set(["TASK_BACKGROUND_WORK_RUNNING", "TASK_BACKGROUND_IDENTITY_UNPROVEN",
  "TASK_BACKGROUND_INSPECTION_FAILED", "TASK_BACKGROUND_STOP_INCOMPLETE", "RUN_PROCESS_IDENTITY_INDETERMINATE"]);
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
      deleteWorktree: false, artifactDisposition: "retain", idempotencyKey: key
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

  async canEraseSelection(item) {
    if (!await this.canEraseSession?.(item.sessionId, item.providers)) return false;
    for (const shadow of item.shadows ?? []) {
      if (!await this.canEraseSession(shadow.sessionId,shadow.providers)) return false;
    }
    return true;
  }

  async startCleanSession(actor, requestId, item, plan, authenticate, release) {
    if (!await this.canEraseSelection(item)) throw coded("PROVIDER_UNAVAILABLE", "无法安全清理会话。", 409);
    const target = await this.#target(item.workerSessionId, plan);
    if (target.worktreeId) {
      target.directoryIdentity = await deletionDirectoryIdentity(target.path);
      if (!target.directoryIdentity) throw coded("WORKTREE_UNAVAILABLE", "工作区不可访问。", 409);
    }
    await authenticate();
    const operation = await this.store.claimSessionCleanupItem(actor, requestId, item, target);
    this.quick.authorizations.set(operation.operationId,{authenticate, release});
    const scheduled = this.#schedule(operation.operationId)
      .finally(() => this.quick.authorizations.delete(operation.operationId));
    this.onChanged("WorkerSessionChanged", {action:"deletion-started", entity:{id:item.workerSessionId}, operation});
    return scheduled;
  }

  async review(workerSessionId, actor) {
    const plan = await this.inspect(workerSessionId, actor);
    if (plan.blockers.some(b => b.code === "CONFLICT_PROCESSING_ACTIVE")) return plan;
    const {projectId, sessionIds, childWorkerSessionIds:childIds, inspection, worktree} = plan;
    const total = plan.artifacts.length;
    plan.artifacts = plan.artifacts.filter(a => !a.preserved);
    plan.preservedArtifactCount = total - plan.artifacts.length;
    const identity = worktree?.path && await deletionDirectoryIdentity(worktree.path);
    plan.selection = {workerSessionId, projectId, sessionIds, childIds, artifactIds:plan.artifacts.map(a=>a.artifactId),
      jobIds:plan.blockers.filter(b => b.jobId).map(b => b.jobId), processKeys:inspection.processKeys ?? [],
      worktreeId:worktree?.worktreeId, branchName:worktree?.branchName, headOid:inspection.worktree?.headOid,
      directory:directoryKey(identity)};
    return plan;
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
      pending.push(...plan.childWorkerSessionIds);
    }
    return { plan: plans[0], requiresConfirmation: plans.some(parentDiscardRisk) };
  }

  async requestDeliveredChild(workerSessionId, input, actor, plan) {
    if (actor?.type !== "parent_session" || plan?.workerSessionId !== workerSessionId) throw scopeChanged();
    return this.#admit(workerSessionId, input, actor, plan);
  }

  async #admit(workerSessionId, input, actor, inspected) {
    let requestedKey = String(input.idempotencyKey ?? "").trim();
    const selectedSession = actor?.selectedSessionId ? {
      id: actor.selectedSessionId, logicalSessionId: actor.selectedLogicalSessionId, projectId: actor.selectedProjectId
    } : null;
    const failedRow = await this.store.readFailedWorkerSessionDeletion(workerSessionId);
    const failed = failedRow && await this.getOperation(failedRow.operation_id);
    if (failed?.retryable && failed.input.actor?.type === actor?.type && failed.input.actor?.id === actor?.id) {
      const sameOptions = options
        .every(field => input[field] === undefined || input[field] === failed.input[field]);
      if (sameOptions) requestedKey = failed.idempotencyKey;
      else if (failed.result?.cleanup?.removalStarted || failed.result?.cleanup?.worktreeRemoved) {
        throw coded("TASK_DELETE_IDEMPOTENCY_CONFLICT", "清理已开始，请沿原删除选项继续，不能更改资源处理范围。", 409);
      }
    }
    if (requestedKey) {
      const replay = requestedKey === failed?.idempotencyKey ? failed : await this.store.getWorkerSessionDeletionOperationByKey(workerSessionId, requestedKey);
      if (replay) {
        if (replay.input.actor?.type !== actor?.type || replay.input.actor?.id !== actor?.id)
          throw coded("TASK_DELETE_FORBIDDEN", "只有原请求方可以恢复删除。", 403);
        if (selectedSession && (selectedSession.logicalSessionId !== workerSessionId
            || !replay.input.target?.sessionIds?.includes(selectedSession.id))) throw scopeChanged();
        if (actor?.selectedReservationId && (replay.input.reservation?.sessionId !== actor.selectedReservationId
            || actor.selectedStartupId && replay.input.reservation?.startupOperationId !== actor.selectedStartupId)) {
          throw coded("TASK_DELETE_SCOPE_INVALID", "原删除操作与所选会话不匹配。", 409);
        }
        if (replay.state === "queued") this.#schedule(replay.operationId);
        if (replay.state !== "failed" || !replay.retryable) return { accepted: true, operation: replay, idempotentReplay: true };
        const original = replay.input;
        // Resume the saved intent, never adopt new disposal options under an old key.
        for (const field of options) {
          if (input[field] !== undefined && input[field] !== original[field]) {
            throw coded("TASK_DELETE_IDEMPOTENCY_CONFLICT", "Deletion options changed; use a new request key.", 409);
          }
        }
        await this.inFlight.get(replay.operationId);
        const task = await this.store.getWorkerSession(workerSessionId);
        if (!task || !await this.authorize({ actor, task, operation: "delete" })) throw coded("TASK_DELETE_FORBIDDEN", "无权恢复删除。", 403);
        const operation = (await this.store.beginAuthorizedWorkerSessionDeletion(workerSessionId, original, requestedKey, { retryFailed: true, selectedSession }));
        if (["queued", "running"].includes(operation.state)) this.#schedule(operation.operationId);
        return { accepted: true, operation, idempotentReplay: true };
      }
    }
    const selection = isTaskDeletionUser(actor) && input.selection;
    const artifactDisposition = input.artifactDisposition ?? (isTaskDeletionUser(actor) ? "retain" : "delete");
    if (!ARTIFACT_DISPOSITIONS.has(artifactDisposition))
      throw coded("TASK_ARTIFACT_DISPOSITION_INVALID", "无效的 Artifact 处理方式。", 400);
    const plan = selection ? null : inspected ?? await this.#inspectForAdmission(workerSessionId, actor, input.deleteWorktree);
    const reservation = plan?.inspection?.reservation;
    if (actor?.selectedReservationId && (reservation?.sessionId !== actor.selectedReservationId
        || actor.selectedStartupId && reservation?.startupOperationId !== actor.selectedStartupId)) {
      throw coded("TASK_DELETE_SCOPE_INVALID", "无法确认这是启动失败的空会话，请刷新启动状态。", 409);
    }
    // Failed allocations need a durable retry receipt even when their checkout is dirty.
    const startupPlan = actor?.type === "startup_cleanup" && input.deleteWorktree ? plan : null;
    if (plan && !startupPlan) this.#assertDeletionAllowed(plan, { ...input, actor });
    const operation = (await this.store.beginAuthorizedWorkerSessionDeletion(
      workerSessionId,
      { mode: mayDiscard(input, actor) ? "force" : "safe", deleteWorktree: input.deleteWorktree !== false,
        artifactDisposition, acknowledgeDataLoss: input.acknowledgeDataLoss === true,
        stopRunning: input.stopRunning === true, cancelStartup: input.cancelStartup === true,
        cancelIntegration: input.cancelIntegration === true,
        actor: { type: actor?.type, id: actor?.id },
        ...(reservation && { reservation, deleteWorktree: false, artifactDisposition: "retain" }),
        resumeCleanup: plan?.inspection?.pendingCleanup ?? null,
        target: plan && await this.#target(workerSessionId, plan) },
      requestedKey || `task-delete:${randomUUID()}`, { selectedSession, selection }
    ));
    if (operation.state === "queued" || operation.state === "running") this.#schedule(operation.operationId, {startupPlan});
    this.onChanged("WorkerSessionChanged", {
      action: "deletion-started",
      entity: { id: workerSessionId },
      operation
    });
    return { accepted: true, operation, idempotentReplay: false };
  }

  async #inspectForAdmission(workerSessionId,actor,deleteWorktree) {
    const plan=await this.inspect(workerSessionId,actor,null,deleteWorktree);
    if (actor?.type!=="conflict_cleanup" || !deleteWorktree || plan.blockers.length!==1 ||
        plan.blockers[0].code!=="TASK_BACKGROUND_WORK_RUNNING" || !plan.worktree?.path || parentDiscardRisk(plan) ||
        plan.childWorkerSessionIds.length || !this.backgroundProject?.releaseManaged) return plan;
    // Closing an idle, verified Provider connection can let its helpers exit.
    // The adapter must establish ownership again. Never signal cwd matches.
    const task=await this.store.getWorkerSession(workerSessionId);
    if (!task || await this.authorize({actor,task,operation:"delete"})!==true) throw scopeChanged();
    const released=await this.backgroundProject.releaseManaged(workerSessionId,plan.worktree.path);
    if (!released?.length) return plan;
    const fresh=await this.inspect(workerSessionId,actor,null,deleteWorktree);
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
    for (const operation of operations) this.#schedule(operation.operationId, {startup:operation});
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

  #schedule(operationId, context = {}) {
    if (this.inFlight.has(operationId)) return this.inFlight.get(operationId);
    const promise = this.#drive(operationId, context).catch(async error=>{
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
    const plan = await this.inspect(operation.workerSessionId, operation.input.actor, operation.operationId, true,
      {item:{intent:operation.input.cleanupIntent}});
    if (plan.status !== "safe" || plan.inspection?.status !== "available" || plan.recoveryAvailable
        || !plan.worktree || plan.worktree.isMain || plan.worktree.dirty || !plan.worktree.mergedIntoMain
        || plan.childWorkerSessionIds?.length) return null;
    const target = await this.#target(operation.workerSessionId, plan);
    if (operation.input.quickCleanup) target.directoryIdentity = await deletionDirectoryIdentity(target.path);
    if (operation.input.target.directory) {
      target.directory = directoryKey(await deletionDirectoryIdentity(target.path));
      target.projectGitBinding ??= null;
    }
    return target;
  }

  async #drive(operationId, {startup, startupPlan}) {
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
    const resumeStage = effect.resumeStage ?? (["session_cleanup","finalizing"].includes(operation.stage) ? operation.stage : null);
    operation = (await this.store.updateWorkerSessionDeletionOperation(operationId, {
      state: "running",
      stage: resumeStage ?? "cleanup",
      startedAt: operation.startedAt ?? new Date().toISOString(),
      attempt: operation.state === "running" ? operation.attempt + 1 : operation.attempt
    }));
    try {
      const {actor, target, deleteWorktree} = operation.input;
      if (actor?.type === "startup_cleanup" && deleteWorktree && !resumeStage) {
        const plan = startupPlan ?? await this.inspect(operation.workerSessionId, actor, operationId);
        this.#assertDeletionAllowed(plan, operation.input);
        if (!target.worktreeId || plan.worktree?.worktreeId !== target.worktreeId) throw scopeChanged();
      }
      const result = await this.#execute(operation, resumeStage, { recovering: Boolean(startup) });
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
      const {stage} = await this.getOperation(operationId);
      const retained = operation.input.quickCleanup && !effect.resumeStage && stage === "cleanup";
      operation = await this.store.settleWorkerSessionDeletionPass(effect, {
        state: "failed",
        stage: retained ? "retained" : error?.code === "TASK_DELETE_USER_CONFIRMATION_REQUIRED" ? "awaiting_user_confirmation" : error?.stage ?? stage,
        errorCode: error?.code ?? "TASK_DELETE_FAILED",
        errorMessage: actionableFailure(error),
        retryable: !retained && error.code !== "PROJECT_GIT_BINDING_CHANGED",
        completedAt: new Date().toISOString()
      });
    }
    if (operation.errorCode === "TASK_DELETE_USER_CONFIRMATION_REQUIRED" && operation.input.actor?.type === "parent_session") {
      // Do not await a retry of this same in-flight operation if another
      // writer finishes delivery while the confirmation is being prepared.
      void this.request(operation.workerSessionId, { ...operation.input, idempotencyKey: operation.idempotencyKey }, operation.input.actor)
        .catch(error => console.warn("[task-deletion-confirmation]", error.code ?? error.message));
    }
    this.onChanged("WorkerSessionChanged", {
      action: operation.state === "succeeded" ? "deleted" : "deletion-failed",
      entity: operation.state === "succeeded" ? {id:operation.workerSessionId} : await this.store.getWorkerSession(operation.workerSessionId) ?? {id:operation.workerSessionId},
      operation
    });
    return operation;
  }

  async inspect(workerSessionId, actor = null, operationId = null, deleteWorktree = true, {item: candidate, preview} = {}) {
    const item = (await this.store.getWorkerSession(workerSessionId));
    if (!item) throw coded("TASK_NOT_FOUND", `Task not found: ${workerSessionId}`, 404);
    // Project automation only inspects a batch candidate. Its permit is
    // re-evaluated in the writer at claim time and cannot authorize request().
    const automatic = actor?.type==="project_cleanup" && candidate?.intent==="batch" && !!preview
      && actor.projectId===item.project_id && actor.workerSessionId===item.id && candidate.workerSessionId===item.id
      && actor.proof && actor.proof===candidate.proof;
    if (!automatic && await this.authorize({ actor, task: item, operation: "delete" }) !== true) {
      throw coded("TASK_DELETE_FORBIDDEN", "You do not have permission to delete this Task.", 403);
    }
    const inspectConflict = actor?.type === "user" && Boolean(item.processing_source);
    const single = candidate?.intent === "single" && isTaskDeletionUser(actor);
    const [associations, sessions, owningIntegrationJob, children] = await Promise.all([
      // Single-row cleanup never disposes documents. In-progress writes are
      // checked by the candidate query and again in the claim transaction.
      single && !inspectConflict ? null : this.store.listWorkerSessionDeletionBlockingAssociations(workerSessionId, { inspectConflict }),
      this.store.listSessionsByWorkerSession(workerSessionId),
      this.store.getActiveWorktreeIntegrationJobForConflictWorkerSession?.(workerSessionId),
      this.store.readDeletionChildWorkerSessions(workerSessionId)
    ]);
    if (item.id !== workerSessionId) throw scopeChanged();
    assertOwnedSessions(item, sessions);
    if (actor?.selectedSessionId && (actor.selectedLogicalSessionId !== workerSessionId || actor.selectedProjectId !== item.project_id
        || actor.selectedSessionId !== item.legacy_session_id
        || !sessions.some(session => session.id === actor.selectedSessionId && session.projectId === item.project_id
          && session.logicalSessionId === actor.selectedLogicalSessionId))) {
      throw coded("TASK_DELETE_SCOPE_INVALID", "所选会话已不属于该任务。", 409);
    }
    const sessionIds = sessions.map(s => s.id);
    const childIds = (children ?? []).map(child => child.id);
    const blockers = [];
    const busy = actor?.type !== "child_delivery" && await asyncSome(sessions, session => readSessionCleanupReason(this.store, session));
    if (inspectConflict && (busy || owningIntegrationJob || associations?.conflict?.active !== false)) {
      // Stopping a turn or discarding a worktree cannot end the owning merge.
      blockers.push({ code: "CONFLICT_PROCESSING_ACTIVE", message: "合并作业或会话仍在处理中，请等待结束后重新检查。" });
      return deletionPlan(item, { status: "none", worktree: null }, [], blockers, sessionIds, associations, childIds);
    }
    if (busy) {
      blockers.push({ code: "SESSION_BUSY", message: "会话正在执行，可选择停止后删除。", action: "stopRunning" });
    }
    const addJob = job => blockers.push({
      code: "ACTIVE_WORKTREE_INTEGRATION_JOB", jobId: job.id, status: job.status, phase: job.phase,
      message: `集成作业 ${job.id}（${job.status}/${job.phase}）占用资源，可请求取消后重试。`,
      action: "cancelIntegration", canResolve: typeof this.cancelIntegration === "function"
    });
    if (owningIntegrationJob) addJob(owningIntegrationJob);
    const previousId = operationId ?? (await this.store.readFailedWorkerSessionDeletion(workerSessionId))?.operation_id;
    const cleanupOperation = previousId && await this.getOperation(previousId);
    const pending = cleanupOperation?.result?.cleanup ?? cleanupOperation?.input?.resumeCleanup;
    if (!item.deletion_worktree_removed_at && pending?.worktreeRemoved) {
      const target = cleanupOperation.input.target;
      if (target) {
        try {
          await assertTaskWorktree(this.store, target.repositoryId, target, item.project_id);
          await assertGitBindingCurrent(this.store, target.projectGitBinding);
        } catch (error) { blockers.push({ code: error.code, message: error.message }); }
        return deletionPlan(item, { status: "available", repositoryId: target.repositoryId, pendingCleanup: pending, recoveryTarget: target,
          worktree: { worktreeId: target.worktreeId, path: target.path, branchName: target.branchName,
            headOid: target.headOid, dirty: false, mergedIntoMain: true, sessions: [] } }, [], blockers, sessionIds, associations, childIds);
      }
    }
    if (item.deletion_worktree_removed_at) {
      return deletionPlan(item, { status: "removed", worktree: null }, [], blockers, sessionIds, associations, childIds);
    }
    const startupCleanup = actor?.type === "startup_cleanup";
    const conflictJob = actor?.type === "conflict_cleanup" ? await this.store.getWorktreeIntegrationJob(actor.id) : null;
    // The claim retires the placeholder. Never look up a guessed Git branch
    // for the resulting session-less Task, even after a process restart.
    const preserveShared = single && candidate.shared;
    const preserve = preserveShared || Boolean(cleanupOperation?.input.reservation && cleanupOperation.input.deleteWorktree === false)
      || (startupCleanup && (cleanupOperation?.input.deleteWorktree ?? deleteWorktree) === false)
      || actor?.type === "child_delivery" && await this.preservesUnboundStartup?.(workerSessionId,actor.id);
    const [activeStart, sandboxStart, inspection] = await Promise.all([
      this.store.readWorkerSessionActiveStartup(workerSessionId),
      this.store.readWorkerSessionActiveExecutionSpace(workerSessionId),
      preserve ? {status:"none",worktree:null} : this.inspectWorktree(workerSessionId, cleanupOperation, { task: item, sessions, failedStartupOnly: startupCleanup, conflictJob, checkIgnoredFiles: !!preview && !single })
    ]);
    if (activeStart || sandboxStart || item.creation_state === "pending") {
      blockers.push({ code: "START_IN_PROGRESS", message: "Task 正在启动，可选择中断启动后删除。", action: "cancelStartup" });
    }
    const treeId = inspection?.worktree?.worktreeId;
    const shared = preserveShared || inspection?.blocker === "SHARED_WITH_ACTIVE_TASK" || treeId &&
      await this.store.readSharedDeletionWorktree(treeId,workerSessionId,sessionIds);
    if (isTaskDeletionUser(actor) && shared) {
      return { ...deletionPlan(item, {status:"none",worktree:null}, [], blockers, sessionIds, associations, childIds),
        sharedWorktree: true };
    }
    // A user can still undo a single deletion during preview. Capture process
    // identities only at submission, before freezing this exact checkout.
    if (this.backgroundProject && inspection?.worktree?.path && !(single && preview)) {
      try {
        const individual = isTaskDeletionUser(actor);
        const background = await this.backgroundProject.inspect(workerSessionId, inspection.worktree.canonicalPath || inspection.worktree.path,
          {preview, details: !single, individual});
        if (background.owners?.length) inspection.processKeys = background.owners.map(deletionProcessKey);
        if (single) {
          if (background.processes.length && (!background.canStop || !inspection.processKeys?.length)) {
            inspection.retainForProcess = true;
          }
        } else if (background.processes.length) {
          const detail = !background.canStop ? "无法安全核验部分进程，请查看进程详情后重试。"
            : individual ? "删除工作区时将自动停止。" : "需要先停止后台进程。";
          blockers.push({ processes: background.processDetails ?? [], code: background.canStop ? "TASK_BACKGROUND_WORK_RUNNING" : "TASK_BACKGROUND_IDENTITY_UNPROVEN",
            message: `后台进程 ${background.processes.map(p => p.pid).join("、")} 仍使用工作区，${detail}`,
            canResolve:background.canStop, ...(!individual && background.canStop && {action:"stopRunning"}) });
        }
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        if (single && PROCESS_BLOCKERS.has(error.code)) inspection.retainForProcess = true;
        else blockers.push({ code: error.code ?? "TASK_BACKGROUND_INSPECTION_FAILED", message: error.message });
      }
    }
    const risks = contentRisks(inspection?.worktree);
    const job = inspection.integrationJob;
    for (const blocker of hardBlockers(inspection)) {
      if (!job || blocker.code !== "ACTIVE_WORKTREE_INTEGRATION_JOB") blockers.push(blocker);
    }
    if (job && job.id !== owningIntegrationJob?.id) addJob(job);
    const plan = deletionPlan(item, inspection, risks, blockers, sessionIds, associations, childIds);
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
    if (shared && !blockers.some(b => b.code === "SHARED_WITH_ACTIVE_TASK"))
      blockers.push({code:"SHARED_WITH_ACTIVE_TASK", message:"工作区仍有其他会话使用。"});
    plan.status = blockers.length ? "blocked" : risks.length ? "risky" : "safe";
    return plan;
  }

  async #target(workerSessionId, plan) {
    if (plan.inspection?.recoveryTarget) {
      const target=plan.inspection.recoveryTarget;
      if (target.workerSessionId!==workerSessionId || target.projectId && target.projectId!==plan.projectId
          || target.parentWorkerSessionId!==plan.parentWorkerSessionId) throw scopeChanged();
      return target;
    }
    const binding = (await this.store.getWorkerSessionDeliveryBinding?.(workerSessionId));
    return { version: 1, workerSessionId, projectId: plan.projectId, parentWorkerSessionId: plan.parentWorkerSessionId,
      repositoryId: plan.inspection?.repositoryId ?? null,
      worktreeId: plan.worktree?.worktreeId ?? null, path: plan.worktree?.path ?? null,
      branchName: plan.worktree?.branchName ?? null, headOid: plan.inspection?.startupHeadOid ?? plan.inspection?.worktree?.headOid ?? null,
      childIds: plan.childWorkerSessionIds ?? [],
      jobIds: plan.blockers.filter(b => b.jobId).map(b => b.jobId),
      processKeys: plan.inspection?.processKeys ?? [],
      ...(plan.inspection?.retainForProcess && {retainForProcess:true}),
      bindingRevision: binding?.binding_revision ?? null,
      ...(plan.inspection?.worktree?.projectGitBinding ? { projectGitBinding: plan.inspection.worktree.projectGitBinding } : {}),
      sessionIds: [...new Set([...plan.sessionIds,
        ...(await this.pendingSessionErasures?.(workerSessionId) ?? []).map(row=>row.session_id)])].sort(),
      artifactIds: plan.artifacts.map(a => a.artifactId).sort() };
  }

  async #execute({workerSessionId, input, operationId, result}, resumeStage, { recovering }) {
    const {target, actor, quickCleanup, artifactDisposition} = input;
    if (target?.workerSessionId !== workerSessionId) throw scopeChanged();
    if (actor?.type === "parent_session" && input.mode === "force")
      throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "丢弃子会话改动需要用户确认。", 409);
    const task = await this.store.getWorkerSession(workerSessionId);
    const remove = !resumeStage && input.deleteWorktree !== false && target.worktreeId && !task?.deletion_worktree_removed_at;
    if (quickCleanup) {
      const auth = this.quick.authorizations.get(operationId);
      if (!resumeStage && actor.id !== "user:local-macos" && !auth) throw coded("DEVICE_AUTH_CHANGED","设备授权已过期。",403);
      await auth?.authenticate();
    } else if (!resumeStage) {
      await this.backgroundProject?.cancelWakeups(workerSessionId);
      if (input.cancelIntegration) for (const id of target.jobIds ?? []) {
        const job = await this.cancelIntegration(id,{actor,workerSessionId});
        if (job && !["completed","canceled","cancelled","failed"].includes(job.status))
          throw coded("ACTIVE_WORKTREE_INTEGRATION_JOB","集成作业尚未停止。",409);
      }
      if (input.cancelStartup) await this.cancelStartup?.(workerSessionId);
      if (!input.reservation && actor?.type !== "child_delivery" && actor?.type !== "conflict_cleanup" && input.stopRunning) {
        for (const id of target.sessionIds) {
          const result = await this.stopSession?.(id,workerSessionId);
          if (!result?.stopped) throw coded("SESSION_BUSY","会话未能停止。",409);
        }
      }
      for (const id of target.childIds ?? []) {
        const child = await this.store.getWorkerSession(id);
        if (!child) continue;
        if (child.parent_logical_session_id !== workerSessionId || child.project_id !== target.projectId) throw scopeChanged();
        const accepted = await this.request(id, {mode:"safe", deleteWorktree:input.deleteWorktree,
          stopRunning:input.stopRunning, artifactDisposition, idempotencyKey:`${operationId}:cascade:${id}`}, actor);
        if (!accepted.operation) throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED","子会话需要确认。",409);
        const result = await this.#schedule(accepted.operation.operationId);
        if (result.state !== "succeeded") throw coded(result.errorCode ?? "TASK_DELETE_FAILED", result.errorMessage, 409);
      }
    }
    let cleanup = result?.cleanup ?? input.resumeCleanup;
    if (remove) {
      const single = quickCleanup && input.cleanupIntent === "single" && isTaskDeletionUser(actor);
      const retained = { worktreeRemoved:false, retainedForProcess:true };
      try {
        if (single && target.retainForProcess) {
          cleanup = retained;
        } else {
          if (!cleanup?.worktreeRemoved && target.path && (!quickCleanup || single)) {
            await this.#releaseWorktreeProcesses(input, single, recovering);
          }
          cleanup = await this.removeWorktree({workerSessionId, force:mayDiscard(input,actor), operationId, target});
        }
      } catch (error) {
        if (actor?.type === "parent_session" && FORCEABLE_RISKS.has(error.code))
          throw coded("TASK_DELETE_USER_CONFIRMATION_REQUIRED",error.message,409);
        // A new occupant or changed PID can race the final Git probe. Never
        // widen the selected PID set or force removal of the directory.
        if (!single || !PROCESS_BLOCKERS.has(error.code) || isWorkspaceOutcomeUnknown(error)) throw error;
        cleanup = retained;
      }
      if (!cleanup?.retainedForProcess) await this.store.markWorkerSessionWorktreeRemoved(workerSessionId);
    }
    if (quickCleanup) this.quick.authorizations.get(operationId)?.release?.();
    let artifactCleanup;
    if (!resumeStage) {
      if (!quickCleanup) {
        await this.store.updateWorkerSessionDeletionOperation(operationId, {stage:"artifact_cleanup"});
        artifactCleanup = await this.handleArtifacts({task, artifacts:target.artifactIds.map(artifactId => ({artifactId})),
          disposition:artifactDisposition, operationId, actor});
        await this.cleanupExecutionSpaces?.(workerSessionId,operationId);
      }
      await this.store.updateWorkerSessionDeletionOperation(operationId, {stage:"session_cleanup",
        ...(cleanup?.retainedForProcess && {result:{...result,cleanup}})});
    }
    // Retire the primary projection after its delegated shadows.
    const ids = new Set(input.reservation ? [] : target.sessionIds);
    if (task?.legacy_session_id && ids.delete(task.legacy_session_id)) ids.add(task.legacy_session_id);
    // Only the primary erasure commits the cleanup receipt. Delegates retire
    // first under the same frozen scope as an explicitly confirmed deletion.
    const primary = quickCleanup && cleanupPrimarySessionId(input);
    if (quickCleanup && !primary) throw scopeChanged();
    if (resumeStage !== "finalizing") for (const id of ids) {
      if (quickCleanup && resumeStage === "session_cleanup" && id !== primary) continue;
      await this.deleteSession(id, {source:"task-deletion", workerSessionId,
        ...(quickCleanup && id === primary && {cleanupOperationId:operationId, resumeHistory:resumeStage === "session_cleanup"})});
    }
    if (!quickCleanup && resumeStage !== "finalizing") await this.store.updateWorkerSessionDeletionOperation(operationId, {stage:"finalizing"});
    const resources = {...await this.store.finalizeWorkerSessionDeletion(workerSessionId), deletedSessionIds:[...ids], artifactCleanup};
    return {ok:true,workerSessionId,cleanup,resources};
  }

  async #releaseWorktreeProcesses(input, single, recovering) {
    if (!this.backgroundProject) return;
    const {actor, target} = input;
    const {workerSessionId, path, processKeys} = target;
    // A confirmed user selection also carries the inspected directory. Neither
    // path authorizes interrupting a conversation via the stopRunning option.
    const direct = single || (isTaskDeletionUser(actor) && Boolean(target.directory));
    if (direct && !single && input.stopRunning && !recovering) {
      await this.backgroundProject.releaseManaged?.(workerSessionId, path);
      // Only a live, explicit stop may cover new occupants of this directory.
      return this.backgroundProject.stopOccupants(path, async () => {
        const { source } = await this.store.readWorkerSessionDeletionRecoveryScope(target);
        if (!source || directoryKey(await deletionDirectoryIdentity(path)) !== target.directory) throw scopeChanged();
      });
    }
    if (direct) {
      const expected = single ? directoryKey(target.directoryIdentity) : target.directory;
      if (!expected || directoryKey(await deletionDirectoryIdentity(path)) !== expected ||
          await this.store.readSharedDeletionWorktree(target.worktreeId,workerSessionId,target.sessionIds)) throw scopeChanged();
    }
    await this.backgroundProject.releaseManaged?.(workerSessionId, path);
    if (actor?.type !== "conflict_cleanup" && (direct || input.stopRunning) && processKeys?.length) {
      if (direct) await assertTaskWorktree(this.store, target.repositoryId, target, target.projectId);
      await this.backgroundProject.stop(workerSessionId, path, processKeys, {individual:isTaskDeletionUser(actor)});
    }
  }

  #assertDeletionAllowed(plan, input) {
    if (input.actor?.type === "startup_cleanup" && plan.childWorkerSessionIds.length) throw coded("TASK_HAS_CHILDREN", "创建失败的任务仍有关联子任务。", 409);
    if (input.actor?.type === "startup_cleanup" && input.deleteWorktree && plan.worktree &&
        !plan.inspection.pendingCleanup && (plan.worktree.dirty || !plan.inspection.unchangedStartupBranch)) {
      throw coded("STARTUP_WORKTREE_CHANGED", "创建失败的工作树含有修改或新增提交，已保留现场。", 409);
    }
    const blockers = plan.blockers.filter(blocker => {
      if (input.deleteWorktree === false && (WORKTREE_ONLY_BLOCKERS.has(blocker.code)
          || blocker.code === "TASK_BACKGROUND_WORK_RUNNING" || blocker.code === "TASK_BACKGROUND_IDENTITY_UNPROVEN")) return false;
      if (mayDiscard(input, input.actor) && ["GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "WORKTREE_LOCKED"].includes(blocker.code)) return false;
      if (input.cancelStartup && this.cancelStartup && plan.blockers.some(b => b.code === "START_IN_PROGRESS") && ["WORKTREE_UNAVAILABLE", "NO_WORKSPACE_ROUTE"].includes(blocker.code)) return false;
      if (blocker.code === "TASK_BACKGROUND_WORK_RUNNING" && blocker.canResolve && input.stopRunning && this.backgroundProject) return false;
      if (blocker.code === "SESSION_BUSY" && input.stopRunning && this.stopSession) return false;
      if (blocker.code === "START_IN_PROGRESS" && input.cancelStartup && this.cancelStartup) return false;
      if (blocker.code === "ACTIVE_WORKTREE_INTEGRATION_JOB" && input.cancelIntegration && this.cancelIntegration && blocker.jobId) return false;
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

function parentDiscardRisk(plan) {
  return plan.worktree?.dirty === true || plan.risks.some(risk => FORCEABLE_RISKS.has(risk.code));
}

function deletionPlan(item, inspection, risks, blockers, sessionIds, associations, childIds) {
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
    sessionIds, associatedSessionCount:sessionIds.length, childWorkerSessionIds: childIds,
    artifacts,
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
  return String(error?.message ?? error ?? "会话删除失败").replace(/\s+/g, " ").trim().slice(0, 1000);
}
