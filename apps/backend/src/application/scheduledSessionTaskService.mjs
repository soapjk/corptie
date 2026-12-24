import { logError } from "../utils/errorDiagnostics.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import {
  beforeExpiration,
  isReadOnlySshConditionScript,
  nextIntervalRun,
  validateScheduledSessionTaskInput,
  validateScheduledSessionTaskPatch
} from "../domain/scheduledSessionTask.mjs";

const execFileAsync = promisify(execFile);
const TERMINAL_TASK_STATUSES = new Set(["cancelled", "completed", "expired"]);

function deliveryIdentity(run) {
  const agentOperationId = run?.agentOperationId ?? null;
  const delivery = run?.actionResults?.find(result => result.agentOperationId === agentOperationId);
  return { agentOperationId, deliveryId: delivery?.deliveryId ?? null };
}

export class ScheduledSessionTaskService {
  constructor(options = {}) {
    this.store = options.store;
    this.pendingEvents = new Map();
    this.eventWrites = new Map();
    this.environment = options.environment;
    this.resolveRoute = options.resolveRoute;
    this.resolveActorLogicalSessionId = options.resolveActorLogicalSessionId ?? null;
    this.authorize = options.authorize;
    this.enqueue = options.enqueue;
    this.activate = options.activate ?? (async () => ({ delivered: true }));
    this.notify = options.notify ?? (async () => ({ delivered: true }));
    this.onEvent = options.onEvent ?? null;
    this.observeListPerformance = options.observeListPerformance ?? null;
    this.inspectProcess = options.inspectProcess ?? inspectProcess;
    this.evaluateCondition = options.evaluateCondition ?? executeConditionScript;
    this.logger = options.logger ?? console;
    this.now = options.now ?? (() => new Date());
    this.leaseOwner = options.leaseOwner ?? `scheduler:${process.pid}:${randomUUID()}`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.tickMs = options.tickMs ?? 1_000;
    this.missedGraceMs = options.missedGraceMs ?? Math.max(1_000, this.tickMs * 2);
    this.timer = null;
    this.tickFlight = null;
    this.stopped = false;
    if (options.maintenance) this.tick = options.maintenance.guard(this.tick.bind(this), { skip: true });
    if (!this.store || !this.environment || typeof this.resolveRoute !== "function"
      || typeof this.authorize !== "function" || typeof this.enqueue !== "function") {
      throw new TypeError("ScheduledSessionTaskService requires store, environment, route, authorization, and enqueue ports.");
    }
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => this.#requestTick("interval"), this.tickMs);
    this.timer.unref?.();
    this.#requestTick("startup");
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopped = true;
    await this.tickFlight?.catch(() => {});
    return Promise.allSettled(this.eventWrites.values());
  }

  async create(input, actor) {
    const taskInput = input ?? {};
    const logicalSessionId = taskInput.logicalSessionId
      ?? (typeof this.resolveActorLogicalSessionId === "function"
        ? await this.resolveActorLogicalSessionId(actor)
        : null);
    const resolvedInput = logicalSessionId ? { ...taskInput, logicalSessionId } : taskInput;
    const now = this.now();
    const normalized = validateScheduledSessionTaskInput(resolvedInput, { now });
    await this.#authorize(actor, normalized.logicalSessionId, "create");
    validateConditionResources(normalized.conditionSpec);
    const executionOwner = await this.executionOwner?.(normalized.logicalSessionId, actor) ?? {};
    // Owner resolution crosses the database boundary. Recheck authorization
    // before admitting a schedule under the returned execution context.
    const scope = await this.#authorize(actor, normalized.logicalSessionId, "create");
    const task = await this.store.createScheduledSessionTask({
      ...normalized,
      policySpec: { ...normalized.policySpec, ...executionOwner },
      automationId: resolvedInput.automationId ?? `scheduled_task:${randomUUID()}`,
      sourceType: actor.type,
      sourceId: actor.id,
      projectId: scope.projectId ?? null,
      environment: this.environment,
      createdAt: now.toISOString()
    });
    await this.#record("ScheduledSessionTaskCreated", task, null, actor, { task });
    return task;
  }

  async get(automationId, actor) {
    await this.#expireDueTasks(this.now());
    const task = await this.#task(automationId);
    await this.#authorize(actor, task.logicalSessionId, "read", task);
    const runs = await this.store.listScheduledSessionRuns(automationId);
    const pending = [...this.pendingEvents.values()].filter(event => event.automationId === automationId);
    const events = await this.store.listScheduledSessionEvents(automationId);
    const persisted = new Set(events.map(event => event.eventId));
    return { ...task, runs, events: [...events, ...pending.filter(event => !persisted.has(event.eventId))].slice(-200) };
  }

  async list(options = {}, actor) {
    const startedAt = performance.now();
    const phases = {};
    const asOf = this.now().toISOString();
    let phaseStartedAt = performance.now();
    // A scoped Detail read must report denied access, not disguise it as an empty card.
    // Unscoped lists still filter each task independently to avoid leaking other Sessions.
    if (options.logicalSessionId) await this.#authorize(actor, options.logicalSessionId, "read");
    phases.scopeAuthorizationMs = roundedMilliseconds(performance.now() - phaseStartedAt);
    phaseStartedAt = performance.now();
    const tasks = await this.store.listScheduledSessionTasks({
      asOf,
      environment: this.environment,
      logicalSessionId: options.logicalSessionId,
      status: options.status,
      overview: options.overview === true
    });
    phases.taskQueryMs = roundedMilliseconds(performance.now() - phaseStartedAt);
    phaseStartedAt = performance.now();
    const authorizedTasks = [];
    for (const task of tasks) {
      try {
        await this.#authorize(actor, task.logicalSessionId, "read", task);
        authorizedTasks.push(task);
      } catch (error) {
        if (!["AUTHORIZATION_REVOKED", "SESSION_NOT_FOUND", "AGENT_TOOL_FORBIDDEN", "ACTOR_REQUIRED"].includes(error.code)) throw error;
      }
    }
    phases.authorizationMs = roundedMilliseconds(performance.now() - phaseStartedAt);
    phaseStartedAt = performance.now();
    const result = authorizedTasks.length && options.includeRuns && !options.overview
      ? attachRuns(authorizedTasks, new Map(await this.store.readScheduledRunGroups(
        authorizedTasks.map((task) => task.automationId)
      )))
      : authorizedTasks;
    phases.runQueryMs = roundedMilliseconds(performance.now() - phaseStartedAt);
    this.observeListPerformance?.({
      operation: "scheduled-task.list",
      requestId: options.requestId ?? null,
      includeRuns: options.includeRuns === true,
      taskCount: result.length,
      phases,
      totalMs: roundedMilliseconds(performance.now() - startedAt)
    });
    return result;
  }

  async update(automationId, input, actor) {
    await this.#expireDueTasks(this.now());
    const task = await this.#task(automationId);
    await this.#authorize(actor, task.logicalSessionId, "update", task);
    if (TERMINAL_TASK_STATUSES.has(task.status)) operationError("TASK_NOT_MUTABLE", `Task ${automationId} is ${task.status}.`);
    const normalized = validateScheduledSessionTaskPatch(input, task, { now: this.now() });
    validateConditionResources(normalized.conditionSpec);
    const updated = await this.store.updateScheduledSessionTask(automationId, {
      name: normalized.name,
      message: normalized.message,
      triggerSpec: normalized.triggerSpec,
      conditionSpecs: normalized.conditionSpecs,
      actions: normalized.actions,
      policySpec: { ...normalized.policySpec,
        ...(task.policySpec?.childManagementMainSessionId ? { childManagementMainSessionId: task.policySpec.childManagementMainSessionId } : {}) },
      risk: normalized.risk,
      runAt: normalized.runAt,
      nextRunAt: normalized.nextRunAt,
      expiresAt: normalized.expiresAt,
      intervalSeconds: normalized.intervalSeconds,
      timezone: normalized.timezone,
      missedPolicy: normalized.missedPolicy,
      conditionSpec: normalized.conditionSpec,
      conditionState: normalized.conditionState,
      processSpec: normalized.processSpec,
      processState: normalized.processState,
      maxRetries: normalized.maxRetries,
      maxConcurrentRuns: normalized.maxConcurrentRuns,
      timeoutSeconds: normalized.timeoutSeconds,
      backpressureLimit: normalized.backpressureLimit,
      status: task.status === "error" ? "active" : task.status,
      retryCount: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      pendingScheduledFor: null
    }, input.resourceVersion ?? task.resourceVersion);
    await this.#record("ScheduledSessionTaskUpdated", updated, null, actor, { before: task, task: updated });
    return updated;
  }

  async pause(automationId, actor) {
    const task = await this.#task(automationId);
    await this.#authorize(actor, task.logicalSessionId, "pause", task);
    operationError("TASK_PAUSE_UNSUPPORTED", "Automations no longer have a paused state; cancel the Automation instead.");
  }

  async resume(automationId, actor, { takeover = false, expectedResourceVersion } = {}) {
    await this.#expireDueTasks(this.now());
    const task = await this.#task(automationId);
    await this.#authorize(actor, task.logicalSessionId, takeover ? "takeover" : "resume", task);
    if (expectedResourceVersion != null && task.resourceVersion !== expectedResourceVersion) {
      operationError("AUTOMATION_CHANGED", "The Automation changed. Refresh before retrying.");
    }
    if (takeover && (task.sourceType || actor.type !== "user")) operationError("TASK_NOT_RESUMABLE", "Only an unclaimed Automation can be taken over by a user.");
    if (task.status !== "error") operationError("TASK_NOT_RESUMABLE", `Task ${automationId} is ${task.status}.`);
    const now = this.now();
    const nextRunAt = task.nextRunAt ?? task.pendingScheduledFor ?? (task.scheduleType === "interval"
      ? new Date(now.getTime() + task.intervalSeconds * 1000).toISOString()
      : now.toISOString());
    const updated = await this.store.updateScheduledSessionTask(automationId, {
      ...(takeover ? { sourceType: "user", sourceId: actor.id } : {}),
      status: "active", nextRunAt, pausedAt: null, retryCount: 0,
      lastErrorCode: null, lastErrorMessage: null, leaseOwner: null, leaseExpiresAt: null
    }, task.resourceVersion);
    await this.#record(takeover ? "ScheduledSessionTaskTakenOver" : "ScheduledSessionTaskResumed", updated, null, actor, {});
    this.#requestTick("resume");
    return updated;
  }

  async cancel(automationId, actor, { expectedResourceVersion } = {}) {
    await this.#expireDueTasks(this.now());
    const task = await this.#task(automationId);
    await this.#authorize(actor, task.logicalSessionId, "cancel", task);
    if (task.status === "cancelled") return task;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      operationError("TASK_NOT_MUTABLE", `Task ${automationId} is ${task.status}.`);
    }
    const timestamp = this.now().toISOString();
    const updated = await this.store.updateScheduledSessionTask(automationId, {
      status: "cancelled", cancelledAt: timestamp, nextRunAt: null,
      leaseOwner: null, leaseExpiresAt: null
    }, expectedResourceVersion ?? task.resourceVersion);
    await this.#record("ScheduledSessionTaskCancelled", updated, null, actor, {});
    return updated;
  }

  async runNow(automationId, actor, { expectedResourceVersion } = {}) {
    await this.#expireDueTasks(this.now());
    const task = await this.#task(automationId);
    await this.#authorize(actor, task.logicalSessionId, "run", task);
    if (expectedResourceVersion != null && task.resourceVersion !== expectedResourceVersion) {
      operationError("AUTOMATION_CHANGED", "The Automation changed. Refresh before retrying.");
    }
    if (task.status !== "active") operationError("TASK_NOT_ACTIVE", `Task ${automationId} is ${task.status}.`);
    const timestamp = this.now().toISOString();
    const nonce = randomUUID();
    const run = await this.store.createScheduledSessionRun({
      runId: `scheduled_run:${nonce}`,
      automationId,
      runKey: `${automationId}:manual:${nonce}`,
      scheduledFor: timestamp,
      triggerKind: "manual",
      triggerReason: "run_now",
      status: "claimed",
      stages: [stage("trigger", "completed", timestamp, { reason: "run_now" })],
      deadlineAt: new Date(this.now().getTime() + task.timeoutSeconds * 1000).toISOString(),
      createdAt: timestamp
    });
    await this.#record("ScheduledSessionTaskDue", task, run, actor, { triggerReason: "run_now" });
    return this.#dispatch(task, run, { preserveSchedule: true });
  }

  tick() {
    if (this.stopped) return Promise.resolve();
    this.tickFlight ??= this.#tick().finally(() => { this.tickFlight = null; });
    return this.tickFlight;
  }

  async #tick() {
    const now = this.now();
    await this.#expireDueTasks(now);
    await this.#recoverExpiredRuns(now);
    if (this.stopped) return;
    const tasks = await this.store.claimDueScheduledSessionTasks({
      environment: this.environment,
      now: now.toISOString(),
      leaseOwner: this.leaseOwner,
      leaseUntil: new Date(now.getTime() + this.leaseMs).toISOString(),
      limit: 50
    });
    for (const task of tasks) {
      try {
        if (task.scheduleType === "condition") await this.#tickCondition(task, now);
        else if (task.scheduleType === "process") await this.#tickProcess(task, now);
        else await this.#tickTime(task, now);
      } catch (error) {
        logError("scheduled-task.trigger", error, { automationId: task.automationId, stage: "trigger" });
        await this.#handleTriggerFailure(task, null, error, now);
      }
    }
  }

  #requestTick(source) {
    void this.tick().catch((error) => {
      logError("scheduled-task.tick", error, { stage: "tick" });
      // SQLite maintenance and another short transaction may temporarily own
      // the writer lock. A scheduler poll is retryable by definition: keep the
      // Backend alive and let the next interval retry instead of turning a
      // background Automation into a process-level unhandled rejection.
      this.logger.warn?.(
        `[scheduled-session-task] tick failed source=${source} code=${error?.code ?? "unknown"} error=${error?.message ?? error}`
      );
    });
  }

  async handleAgentWorkEvent(type, operation) {
    const result = await this.store.commitScheduledWorkEvent(type, operation, this.environment, this.leaseOwner, this.now().toISOString());
    if (result?.notification) await this.onEvent?.(result.notification.type, result.notification.payload);
    return result?.run ?? result;
  }

  async #tickTime(task, now) {
    const scheduledFor = task.pendingScheduledFor ?? task.nextRunAt;
    const missed = now.getTime() - new Date(scheduledFor).getTime() > this.missedGraceMs;
    if (missed) {
      const missedRun = await this.store.createScheduledSessionRun({
        runId: stableId("scheduled_missed", task.automationId, scheduledFor),
        automationId: task.automationId,
        runKey: `${task.automationId}:missed:${scheduledFor}`,
        scheduledFor,
        triggerKind: "recovery",
        triggerReason: "backend_or_computer_unavailable",
        status: "missed",
        createdAt: now.toISOString()
      });
      await this.#record("ScheduledSessionRunMissed", task, missedRun, { type: "system", id: this.leaseOwner }, {
        scheduledFor, policy: task.missedPolicy
      });
      const policy = task.policySpec?.misfire ?? (task.missedPolicy === "skip" ? "skip" : "fireOnce");
      if (policy === "skip") {
        return await this.#advanceWithoutDispatch(task, now, "missed_policy_skip");
      }
      if (policy === "catchUp" && task.scheduleType === "interval") {
        return this.#catchUp(task, scheduledFor, now);
      }
    }
    const runKey = `${task.automationId}:scheduled:${scheduledFor}`;
    const existing = await this.store.getScheduledSessionRunByKey(runKey);
    const run = existing ?? await this.store.createScheduledSessionRun({
      runId: stableId("scheduled_run", task.automationId, scheduledFor),
      automationId: task.automationId,
      runKey,
      scheduledFor,
      triggerKind: missed ? "recovery" : "scheduled",
      triggerReason: missed ? "missed_run_coalesced" : "schedule_due",
      status: "claimed",
      attemptCount: task.retryCount + 1,
      stages: [stage("trigger", "completed", now.toISOString(), { missed })],
      deadlineAt: new Date(now.getTime() + task.timeoutSeconds * 1000).toISOString(),
      createdAt: now.toISOString()
    });
    await this.#record("ScheduledSessionTaskDue", task, run, { type: "system", id: this.leaseOwner }, {
      scheduledFor, missed
    });
    await this.#dispatch(task, run);
  }

  async #tickProcess(task, now) {
    const observation = await this.inspectProcess(task.processSpec);
    const state = {
      ...(task.processState ?? {}),
      firstObservedAt: task.processState?.firstObservedAt ?? now.toISOString(),
      lastObservedAt: now.toISOString(),
      lastObservation: observation
    };
    if (observation.state === "running") {
      await this.store.updateScheduledSessionTask(task.automationId, {
        processState: state,
        nextRunAt: new Date(now.getTime() + task.processSpec.pollIntervalSeconds * 1000).toISOString(),
        leaseOwner: null,
        leaseExpiresAt: null,
        lastErrorCode: null,
        lastErrorMessage: null
      });
      return;
    }
    if (observation.state === "indeterminate") {
      const error = operationError(observation.errorCode ?? "PROCESS_STATE_INDETERMINATE", observation.errorMessage);
      throw error;
    }
    state.terminalObservedAt = now.toISOString();
    const identity = task.processSpec.expectedStartTime ?? state.firstObservedAt ?? task.createdAt;
    const runKey = `${task.automationId}:process:${task.processSpec.pid}:${identity}`;
    const run = await this.store.getScheduledSessionRunByKey(runKey) ?? await this.store.createScheduledSessionRun({
      runId: stableId("scheduled_run", task.automationId, runKey),
      automationId: task.automationId,
      runKey,
      scheduledFor: now.toISOString(),
      triggerKind: "process",
      triggerReason: observation.reason,
      status: "claimed",
      exitStatus: observation.exitStatus,
      stages: [stage("trigger", "completed", now.toISOString(), { observation })],
      deadlineAt: new Date(now.getTime() + task.timeoutSeconds * 1000).toISOString(),
      createdAt: now.toISOString()
    });
    await this.store.updateScheduledSessionTask(task.automationId, { processState: state });
    await this.#record("ScheduledSessionTaskDue", task, run, { type: "system", id: this.leaseOwner }, {
      triggerReason: observation.reason,
      exitStatus: observation.exitStatus
    });
    await this.#dispatch(task, run);
  }

  async #tickCondition(task, now) {
    // A condition script is itself a side effect. Recheck the persisted,
    // host-derived creator before every execution, not only before delivery.
    await this.#authorize(
      { type: task.sourceType, id: task.sourceId },
      task.logicalSessionId,
      "trigger",
      task
    );
    const observation = await this.evaluateCondition(task.conditionSpec);
    const state = {
      ...(task.conditionState ?? {}),
      firstObservedAt: task.conditionState?.firstObservedAt ?? now.toISOString(),
      lastObservedAt: now.toISOString(),
      lastObservation: observation
    };
    if (observation.state === "not_matched" || observation.fire === false) {
      await this.store.updateScheduledSessionTask(task.automationId, {
        conditionState: state,
        nextRunAt: new Date(now.getTime() + task.conditionSpec.checkIntervalSeconds * 1000).toISOString(),
        leaseOwner: null,
        leaseExpiresAt: null,
        retryCount: 0,
        lastErrorCode: null,
        lastErrorMessage: null
      });
      return;
    }
    if (observation.state === "indeterminate") {
      await this.store.updateScheduledSessionTask(task.automationId, { conditionState: state });
      operationError(observation.errorCode ?? "CONDITION_STATE_INDETERMINATE", observation.errorMessage);
    }
    state.terminalObservedAt = now.toISOString();
    const runKey = `${task.automationId}:condition:${task.createdAt}`;
    const run = await this.store.getScheduledSessionRunByKey(runKey) ?? await this.store.createScheduledSessionRun({
      runId: stableId("scheduled_run", task.automationId, runKey),
      automationId: task.automationId,
      runKey,
      scheduledFor: now.toISOString(),
      triggerKind: "condition",
      triggerReason: "condition_script_satisfied",
      status: "claimed",
      conditionResult: observation,
      stages: [stage("condition", "completed", now.toISOString(), { result: observation })],
      deadlineAt: new Date(now.getTime() + task.timeoutSeconds * 1000).toISOString(),
      createdAt: now.toISOString()
    });
    await this.store.updateScheduledSessionTask(task.automationId, { conditionState: state });
    await this.#record("ScheduledSessionTaskDue", task, run, { type: "system", id: this.leaseOwner }, {
      triggerReason: "condition_script_satisfied",
      conditionResult: observation
    });
    await this.#dispatch(task, run);
  }

  async #enqueueMessageOnce(work, previousOperationId) {
    // A scheduler lease can expire or an enqueue reply can be lost. Only read
    // the original operation in either case. Never submit the message again.
    let failure;
    if (!previousOperationId) {
      try { return await this.enqueue(work); }
      catch (error) { failure = error; }
    }
    let saved;
    try { saved = await this.store.getAgentTask(previousOperationId ?? work.operationId); }
    catch (readError) { throw failure ?? readError; }
    if (saved?.operationId === work.operationId && saved.sessionId === work.sessionId
        && saved.source?.automationId === work.source.automationId
        && saved.source.scheduledRunId === work.source.scheduledRunId
        && saved.source.deliveryId === work.source.deliveryId) {
      return { task: saved, inserted: false };
    }
    if (failure) throw failure;
    operationError("AUTOMATION_DELIVERY_RECEIPT_INVALID", "未找到原定时消息的入队回执，已停止发送。");
  }

  async #dispatch(task, run, options = {}) {
    const now = this.now();
    try {
      // Authorization is re-evaluated immediately before the side effect.
      // Persisted creator identity is host-derived at creation time; it is
      // never accepted from the scheduled message or model arguments.
      await this.#authorize(
        { type: task.sourceType, id: task.sourceId },
        task.logicalSessionId,
        "trigger",
        task
      );
      run = await this.store.updateScheduledSessionRun(run.runId, {
        stages: appendStage(run.stages, stage("authorization", "completed", now.toISOString()))
      });
      const actions = task.actions?.length ? task.actions : [{ type: "queueSessionMessage", message: task.message }];
      if (!actions.some(action => action.type === "queueSessionMessage")) {
        if (await this.store.countActiveScheduledSessionRuns(task.automationId) > task.maxConcurrentRuns) {
          operationError("AUTOMATION_CONCURRENCY_LIMIT", `Automation ${task.automationId} reached its concurrent run limit.`);
        }
        if (await this.store.countPendingScheduledSessionRunsForLogicalSession(task.logicalSessionId) > task.backpressureLimit) {
          operationError("AUTOMATION_BACKPRESSURE", `Logical Session ${task.logicalSessionId} reached its automation queue limit.`);
        }
      }
      const route = await this.resolveRoute(task.logicalSessionId, task);
      if (!route?.sessionId) {
        operationError("ROUTE_UNAVAILABLE", `Logical Session ${task.logicalSessionId} has no mailbox address.`);
      }
      run = await this.store.updateScheduledSessionRun(run.runId, {
        bindingId: route.binding?.bindingId,
        providerSessionId: route.binding?.providerSessionId,
        routingVersion: route.binding?.routingVersion,
        stages: appendStage(run.stages, stage("routing", "completed", now.toISOString(), {
          logicalSessionId: task.logicalSessionId,
          bindingId: route.binding?.bindingId,
          routingVersion: route.binding?.routingVersion
        }))
      });
      let currentTask = await this.store.getScheduledSessionTask(task.automationId);
      // Routing can outlast a lease. Only the current scheduler may enqueue.
      if (!options.preserveSchedule && currentTask?.leaseOwner && currentTask.leaseOwner !== this.leaseOwner) return run;
      if (currentTask?.status !== "active" || beforeExpiration(now.toISOString(), currentTask.expiresAt) == null) {
        if (currentTask?.status === "active") currentTask = await this.#expireTask(currentTask, now);
        const cancelledRun = await this.store.updateScheduledSessionRun(run.runId, {
          status: "cancelled",
          errorCode: currentTask?.status === "cancelled" ? "TASK_CANCELLED" : "TASK_EXPIRED",
          errorMessage: "The task became inactive before queue delivery.",
          completedAt: now.toISOString()
        });
        await this.#record("ScheduledSessionRunCancelled", currentTask, cancelledRun, {
          type: "system", id: this.leaseOwner
        }, { reason: "cancelled_before_delivery" });
        return cancelledRun;
      }
      const actionResults = [];
      let queuedOperation = null;
      for (let index = 0; index < actions.length; index += 1) {
        const action = actions[index];
        run = await this.store.updateScheduledSessionRun(run.runId, {
          stages: appendStage(run.stages, stage(`action:${index}:${action.type}`, "running", this.now().toISOString()))
        });
        if (action.type === "queueSessionMessage") {
          const message = run.conditionResult?.message
            ? { ...action.message, text: run.conditionResult.message }
            : action.message;
          const deliveryId = stableId(
            "scheduled_delivery",
            run.runId,
            message.type ?? "scheduled_session_message",
            message.text,
            JSON.stringify(message.payload ?? null)
          );
          // A fast queue consumer may start or finish before enqueue returns.
          const agentOperationId = `scheduled:${deliveryId}`;
          const previousOperationId = run.agentOperationId;
          if (!previousOperationId) run = await this.store.updateScheduledSessionRun(run.runId, { agentOperationId });
          const enqueueResult = await this.#enqueueMessageOnce({
            operationId: agentOperationId,
            agentId: route.agentId,
            sessionId: route.sessionId,
            kind: "user",
            priority: 75,
            text: message.text,
            source: {
              type: "scheduled_session_task",
              automationId: task.automationId,
              scheduledRunId: run.runId,
              automationName: task.name ?? null,
              messageType: message.type,
              payload: message.payload,
              triggerKind: run.triggerKind,
              triggerReason: run.triggerReason,
              scheduledFor: run.scheduledFor,
              deliveryId,
              exitStatus: run.exitStatus,
              conditionResult: run.conditionResult
            },
            localVisibility: "normal",
            createdAt: now.toISOString()
          }, previousOperationId);
          queuedOperation = enqueueResult?.task ?? enqueueResult;
          if (queuedOperation?.operationId !== agentOperationId) {
            operationError("AUTOMATION_DELIVERY_RECEIPT_INVALID", `Delivery ${deliveryId} did not return the expected operation.`);
          }
          const deduplicated = enqueueResult?.inserted === false;
          actionResults.push({
            type: action.type,
            status: deduplicated ? "deduplicated" : "queued",
            deliveryId,
            agentOperationId: queuedOperation.operationId,
            completedAt: this.now().toISOString()
          });
          await this.#record(
            deduplicated ? "ScheduledSessionDeliveryDeduplicated" : "ScheduledSessionDeliveryCommitted",
            task,
            run,
            { type: "system", id: this.leaseOwner },
            { scheduledFor: run.scheduledFor, deliveryId, agentOperationId: queuedOperation.operationId }
          );
        } else if (action.type === "activateSession") {
          await this.activate({ logicalSessionId: task.logicalSessionId, sessionId: route.sessionId, automationId: task.automationId, runId: run.runId });
          actionResults.push({ type: action.type, status: "requested", completedAt: this.now().toISOString() });
        } else if (action.type === "localNotification") {
          await this.notify({ ...action, logicalSessionId: task.logicalSessionId, sessionId: route.sessionId, automationId: task.automationId, runId: run.runId });
          actionResults.push({ type: action.type, status: "requested", completedAt: this.now().toISOString() });
        } else {
          operationError("AUTOMATION_ACTION_UNSUPPORTED", `Unsupported Automation action ${action.type}.`);
        }
        run = await this.store.updateScheduledSessionRun(run.runId, {
          actionResults,
          stages: appendStage(run.stages, stage(
            `action:${index}:${action.type}`,
            action.type === "queueSessionMessage" ? "completed" : "dispatched",
            this.now().toISOString()
          ))
        });
      }
      const deliveryStatus = queuedOperation ? "queued" : "completed";
      const dispatchPatch = {
        status: deliveryStatus,
        agentOperationId: queuedOperation?.operationId ?? null,
        bindingId: route.binding?.bindingId,
        providerSessionId: route.binding?.providerSessionId,
        routingVersion: route.binding?.routingVersion,
        queuedAt: queuedOperation ? now.toISOString() : null,
        completedAt: queuedOperation ? null : now.toISOString(),
        stages: appendStage(run.stages, stage("dispatch", "completed", this.now().toISOString(), { status: deliveryStatus })),
        actionResults,
        errorCode: null,
        errorMessage: null
      };
      const taskPatch = options.preserveSchedule ? {
        lastRunId: run.runId,
        lastRunStatus: deliveryStatus,
        lastRunAt: now.toISOString(),
        lastErrorCode: null,
        lastErrorMessage: null
      } : this.#successTaskPatch(task, { ...run, status:deliveryStatus }, now);
      const {updatedRun, updatedTask} = await this.store.commitScheduledDispatch(task.automationId, run.runId, dispatchPatch, {
        ...taskPatch,
        leaseOwner: null,
        leaseExpiresAt: null,
        retryCount: 0,
        pendingScheduledFor: null
      });
      await this.#record(queuedOperation ? "ScheduledSessionRunQueued" : "ScheduledSessionRunCompleted", updatedTask, updatedRun, { type: "system", id: this.leaseOwner }, {
        agentOperationId: queuedOperation?.operationId ?? null,
        targetSessionId: route.sessionId,
        bindingId: route.binding?.bindingId,
        routingVersion: route.binding?.routingVersion
      });
      return updatedRun;
    } catch (error) {
      logError("scheduled-task.execute", error, { automationId: task.automationId, stage: "execute" });
      return await this.#handleTriggerFailure(task, run, error, now, options);
    }
  }

  #successTaskPatch(task, run, now) {
    if (task.scheduleType === "interval") {
      const nextRunAt = nextIntervalRun(run.scheduledFor, task.intervalSeconds, now);
      return {
        status: "active",
        nextRunAt: beforeExpiration(nextRunAt, task.expiresAt),
        lastRunId: run.runId,
        lastRunStatus: run.status,
        lastRunAt: now.toISOString(),
        lastErrorCode: null,
        lastErrorMessage: null
      };
    }
    return {
      status: "completed",
      nextRunAt: null,
      completedAt: now.toISOString(),
      lastRunId: run.runId,
      lastRunStatus: run.status,
      lastRunAt: now.toISOString(),
      lastErrorCode: null,
      lastErrorMessage: null
    };
  }

  async #advanceWithoutDispatch(task, now, reason) {
    const patch = task.scheduleType === "interval"
      ? { status: "active", nextRunAt: beforeExpiration(
        nextIntervalRun(task.nextRunAt, task.intervalSeconds, now), task.expiresAt
      ) }
      : task.expiresAt == null
        ? { status: "completed", nextRunAt: null, completedAt: now.toISOString() }
        : { status: "active", nextRunAt: null };
    const updated = await this.store.updateScheduledSessionTask(task.automationId, {
      ...patch,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastRunStatus: "missed",
      lastRunAt: now.toISOString(),
      lastErrorCode: null,
      lastErrorMessage: reason
    });
    return updated;
  }

  async #catchUp(task, firstScheduledFor, now) {
    const limit = task.policySpec?.maxCatchUpRuns ?? 10;
    const intervalMs = task.intervalSeconds * 1000;
    const slots = [];
    for (let at = new Date(firstScheduledFor).getTime(); at <= now.getTime() && slots.length < limit; at += intervalMs) {
      slots.push(new Date(at).toISOString());
    }
    let lastRun = null;
    for (const scheduledFor of slots) {
      const runKey = `${task.automationId}:scheduled:${scheduledFor}`;
      const run = await this.store.getScheduledSessionRunByKey(runKey) ?? await this.store.createScheduledSessionRun({
        runId: stableId("scheduled_run", task.automationId, scheduledFor),
        automationId: task.automationId,
        runKey,
        scheduledFor,
        triggerKind: "recovery",
        triggerReason: "misfire_catch_up",
        status: "claimed",
        stages: [stage("trigger", "completed", now.toISOString(), { missed: true, policy: "catchUp" })],
        deadlineAt: new Date(now.getTime() + task.timeoutSeconds * 1000).toISOString(),
        createdAt: now.toISOString()
      });
      await this.#record("ScheduledSessionTaskDue", task, run, { type: "system", id: this.leaseOwner }, {
        scheduledFor, missed: true, policy: "catchUp"
      });
      lastRun = await this.#dispatch(task, run, { preserveSchedule: true });
    }
    const nextRunAt = beforeExpiration(
      nextIntervalRun(slots.at(-1) ?? firstScheduledFor, task.intervalSeconds, now), task.expiresAt
    );
    await this.store.updateScheduledSessionTask(task.automationId, {
      status: "active",
      nextRunAt,
      pendingScheduledFor: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastRunId: lastRun?.runId ?? task.lastRunId,
      lastRunStatus: lastRun?.status ?? "missed",
      lastRunAt: now.toISOString()
    });
    return lastRun;
  }

  async #recoverExpiredRuns(now) {
    for (const run of await this.store.listExpiredScheduledSessionRuns(now.toISOString(), this.environment)) {
      const task = await this.store.getScheduledSessionTask(run.automationId);
      if (!task) continue;
      const error = new Error(`Automation run ${run.runId} exceeded ${task.timeoutSeconds} seconds.`);
      error.code = "AUTOMATION_RUN_TIMEOUT";
      if (run.status === "claimed") await this.#handleTriggerFailure(task, run, error, now);
      else await this.#handleExecutionTimeout(task, run, error, now);
    }
  }

  async #handleExecutionTimeout(task, run, error, now) {
    const currentTask = await this.store.getScheduledSessionTask(task.automationId) ?? task;
    const failedRun = await this.store.updateScheduledSessionRun(run.runId, {
      status: "failed",
      errorCode: error.code,
      errorMessage: error.message,
      completedAt: now.toISOString()
    });
    let updatedTask = currentTask;
    if (currentTask.lastRunId === run.runId) {
      updatedTask = await this.store.updateScheduledSessionTask(task.automationId, {
        lastRunStatus: "failed",
        lastRunAt: now.toISOString(),
        lastErrorCode: error.code,
        lastErrorMessage: error.message
      });
    }
    await this.#record("ScheduledSessionRunFailed", updatedTask, failedRun, {
      type: "system", id: this.leaseOwner
    }, {
      errorCode: error.code,
      errorMessage: error.message,
      scheduledFor: run.scheduledFor,
      ...deliveryIdentity(run),
      retryCount: currentTask.retryCount,
      willRetry: false,
      retrySuppressed: "delivery_already_committed"
    });
    return failedRun;
  }

  async #handleTriggerFailure(task, run, error, now = this.now(), options = {}) {
    task = await this.store.getScheduledSessionTask(task.automationId) ?? task;
    const code = error?.code ?? "SCHEDULE_TRIGGER_FAILED";
    const message = error?.message ?? String(error);
    const retryCount = task.retryCount + 1;
    const permanent = error?.committed === true || [
      "SESSION_NOT_FOUND", "SESSION_ARCHIVED", "AGENT_NOT_FOUND", "ROUTE_UNAVAILABLE",
      "AUTHORIZATION_REVOKED", "ENVIRONMENT_MISMATCH", "PROCESS_IDENTITY_MISMATCH"
    ].includes(code);
    const scheduledFor = task.pendingScheduledFor ?? task.nextRunAt ?? now.toISOString();
    let failedRun = run;
    if (!failedRun && !["condition", "process"].includes(task.scheduleType)) {
      const runKey = `${task.automationId}:scheduled:${scheduledFor}`;
      failedRun = await this.store.getScheduledSessionRunByKey(runKey) ?? await this.store.createScheduledSessionRun({
        runId: stableId("scheduled_run", task.automationId, scheduledFor),
        automationId: task.automationId,
        runKey,
        scheduledFor,
        triggerKind: "scheduled",
        triggerReason: "schedule_due",
        status: "claimed",
        createdAt: now.toISOString()
      });
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      failedRun = failedRun?.runId
        ? (await this.store.getScheduledSessionRun(failedRun.runId) ?? failedRun)
        : failedRun;
      await this.#record("ScheduledSessionRunFailed", task, failedRun, { type: "system", id: this.leaseOwner }, {
        errorCode: code,
        errorMessage: message,
        scheduledFor: failedRun?.scheduledFor ?? scheduledFor,
        ...deliveryIdentity(failedRun),
        retryCount: task.retryCount,
        willRetry: false,
        retrySuppressed: `task_${task.status}`
      });
      if (options.preserveSchedule) throw error;
      return failedRun;
    }
    // A later interval is a distinct user-scheduled occurrence. A failure of
    // this occurrence must not put its Session message into retry_wait.
    const messageRun = Boolean(failedRun && (failedRun.agentOperationId || (task.actions?.length
      ? task.actions.some(action => action.type === "queueSessionMessage") : task.message)));
    const willRetry = !messageRun && !permanent && retryCount <= task.maxRetries;
    const nextInterval = messageRun && !permanent && task.scheduleType === "interval" && !options.preserveSchedule;
    const runStatus = willRetry ? "retry_wait" : "failed";
    if (failedRun) {
      failedRun = await this.store.updateScheduledSessionRun(failedRun.runId, {
        status: runStatus,
        attemptCount: retryCount,
        errorCode: code,
        errorMessage: message,
        completedAt: willRetry ? null : now.toISOString()
      });
    }
    let nextRunAt = task.nextRunAt;
    if (nextInterval) {
      nextRunAt = beforeExpiration(nextIntervalRun(failedRun.scheduledFor, task.intervalSeconds, now), task.expiresAt);
    } else if (willRetry && !options.preserveSchedule) {
      const delayMs = Math.min(60_000, 1_000 * (2 ** Math.min(retryCount - 1, 6)));
      nextRunAt = beforeExpiration(new Date(now.getTime() + delayMs).toISOString(), task.expiresAt);
    }
    const updated = await this.store.updateScheduledSessionTask(task.automationId, {
      status: options.preserveSchedule ? task.status : (willRetry || nextInterval ? "active" : "error"),
      nextRunAt,
      pendingScheduledFor: options.preserveSchedule ? task.pendingScheduledFor : willRetry ? scheduledFor : null,
      retryCount: messageRun ? 0 : retryCount,
      lastRunId: failedRun?.runId ?? task.lastRunId,
      lastRunStatus: runStatus,
      lastRunAt: now.toISOString(),
      lastErrorCode: code,
      lastErrorMessage: message,
      leaseOwner: null,
      leaseExpiresAt: null
    });
    await this.#record("ScheduledSessionRunFailed", updated, failedRun, { type: "system", id: this.leaseOwner }, {
      errorCode: code,
      errorMessage: message,
      retryCount: updated.retryCount,
      willRetry
    });
    if (options.preserveSchedule) throw error;
    return failedRun;
  }

  async #expireDueTasks(now) {
    for (const task of await this.store.listExpiredActiveScheduledSessionTasks(this.environment, now.toISOString())) {
      await this.#expireTask(task, now);
    }
  }

  async #expireTask(task, now) {
    const updated = await this.store.updateScheduledSessionTask(task.automationId, {
      status: "expired",
      nextRunAt: null,
      pendingScheduledFor: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      completedAt: now.toISOString()
    });
    await this.#record("ScheduledSessionTaskExpired", updated, null, { type: "system", id: this.leaseOwner }, {
      expiresAt: updated.expiresAt
    });
    return updated;
  }

  async #task(automationId) {
    const task = await this.store.getScheduledSessionTask(automationId);
    if (!task || task.environment !== this.environment) operationError("SCHEDULED_TASK_NOT_FOUND", "计划任务 not found.");
    return task;
  }

  async #authorize(actor, logicalSessionId, action, task = null) {
    if (task && !task.sourceType && !["read","cancel"].includes(action) && !(action === "takeover" && actor?.type === "user"))
      operationError("AUTOMATION_TAKEOVER_REQUIRED", "Select this Automation for user takeover before it can run.");
    if (!["session","user"].includes(actor?.type) || !actor?.id) operationError("ACTOR_REQUIRED", "An authenticated actor is required.");
    return await this.authorize({ actor, logicalSessionId, action, task, environment: this.environment }) ?? {};
  }

  async #record(type, task, run, actor, payload) {
    const event = {
      eventId: randomUUID(),
      automationId: task.automationId,
      runId: run?.runId ?? null,
      type,
      actorType: actor?.type ?? null,
      actorId: actor?.id ?? null,
      payload,
      environment: this.environment,
      createdAt: this.now().toISOString()
    };
    this.pendingEvents.set(event.eventId, event);
    const previous = this.eventWrites.get(task.automationId) ?? Promise.resolve();
    const write = previous.then(() => this.store.recordScheduledSessionEvent(event))
      .catch(error => logError("scheduled-session.event", error, { stage: "persist", automationId: task.automationId }))
      .finally(() => {
        this.pendingEvents.delete(event.eventId);
        if (this.eventWrites.get(task.automationId) === write) this.eventWrites.delete(task.automationId);
      });
    this.eventWrites.set(task.automationId, write);
    void Promise.resolve().then(() => this.onEvent?.(type, { task, run, event, ...payload }))
      .catch(error => logError("scheduled-session.event", error, { stage: "publish", automationId: task.automationId }));
    return event;
  }
}

export async function inspectProcess(spec) {
  try {
    process.kill(spec.pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") {
      return {
        state: "exited",
        reason: "process_disappeared",
        exitStatus: { kind: "unknown", code: null, signal: null, diagnostic: "The OS no longer exposes the monitored process." }
      };
    }
    return {
      state: "indeterminate",
      errorCode: error.code === "EPERM" ? "PROCESS_PERMISSION_DENIED" : "PROCESS_INSPECTION_FAILED",
      errorMessage: error.message
    };
  }
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-p", String(spec.pid), "-o", "lstart=", "-o", "stat=", "-o", "xstat="]
    );
    return processObservationFromPs(stdout, spec);
  } catch (error) {
    logError("scheduled-task.process-inspection", error, { stage: "process-inspection" });
    return { state: "indeterminate", errorCode: "PROCESS_INSPECTION_FAILED", errorMessage: error.message };
  }
}

export async function executeConditionScript(spec) {
  try {
    const resourceWrappedScript = [
      "ulimit -t 5",
      "ulimit -f 128",
      spec.script
    ].join("\n");
    const sandboxProfile = [
      "(version 1)",
      "(deny default)",
      "(allow process*)",
      "(allow file-read*)",
      '(allow file-write-data (literal "/dev/null"))',
      isReadOnlySshConditionScript(spec.script) ? "(allow network-outbound)" : null,
      "(allow sysctl-read)",
      "(allow mach-lookup)"
    ].filter(Boolean).join(" ");
    const command = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/bin/zsh";
    const args = process.platform === "darwin"
      ? ["-p", sandboxProfile, "/bin/zsh", "-f", "-c", resourceWrappedScript]
      : ["-f", "-c", resourceWrappedScript];
    const { stdout, stderr } = await execFileAsync(
      command,
      args,
      {
        cwd: spec.workingDirectory ?? undefined,
        timeout: spec.timeoutSeconds * 1_000,
        maxBuffer: 65_536,
        env: {
          PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
          LANG: "en_US.UTF-8",
          CORPTIE_SCHEDULED_TASK: "1",
          CORPTIE_AUTOMATION_OBSERVER: "readonly-v1"
        }
      }
    );
    return conditionObservation("matched", 0, stdout, stderr);
  } catch (error) {
    if (error.killed || error.signal === "SIGTERM" && error.code == null) {
      return {
        state: "indeterminate",
        errorCode: "CONDITION_SCRIPT_TIMEOUT",
        errorMessage: `Condition script exceeded ${spec.timeoutSeconds} seconds.`,
        stdout: boundedOutput(error.stdout),
        stderr: boundedOutput(error.stderr)
      };
    }
    if (Number.isInteger(error.code)) {
      return conditionObservation("not_matched", error.code, error.stdout, error.stderr);
    }
    return {
      state: "indeterminate",
      errorCode: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ? "CONDITION_OUTPUT_LIMIT_EXCEEDED"
        : "CONDITION_SCRIPT_EXECUTION_FAILED",
      errorMessage: error.message,
      stdout: boundedOutput(error.stdout),
      stderr: boundedOutput(error.stderr)
    };
  }
}

function conditionObservation(state, exitCode, stdout, stderr) {
  const boundedStdout = boundedOutput(stdout);
  const structured = structuredConditionResult(boundedStdout);
  if (structured) {
    return {
      state: structured.state,
      fire: structured.fire,
      message: structured.message,
      observerState: structured.statePayload,
      exitCode,
      stdout: boundedStdout,
      stderr: boundedOutput(stderr),
      protocol: "structured-json-v1",
      sandbox: process.platform === "darwin" ? "macos-readonly" : "resource-limited"
    };
  }
  return {
    state,
    exitCode,
    stdout: boundedStdout,
    stderr: boundedOutput(stderr)
  };
}

function structuredConditionResult(stdout) {
  const line = String(stdout).split(/\r?\n/).map((value) => value.trim()).filter(Boolean).at(-1);
  if (!line?.startsWith("{")) return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value.fire !== "boolean") return null;
  if (value.message != null && typeof value.message !== "string") return null;
  if (value.state != null && (typeof value.state !== "object" || Array.isArray(value.state))) return null;
  return {
    fire: value.fire,
    message: value.message ?? null,
    statePayload: value.state ?? null,
    state: value.fire ? "matched" : "not_matched"
  };
}

function boundedOutput(value) {
  const text = String(value ?? "");
  return text.length <= 16_384 ? text : `${text.slice(0, 16_384)}\n[truncated]`;
}

function stage(name, status, at, details = {}) {
  return { name, status, at, details };
}

function appendStage(stages, next) {
  const values = Array.isArray(stages) ? [...stages] : [];
  const runningIndex = values.findIndex((value) => value.name === next.name && value.status === "running");
  if (runningIndex >= 0 && next.status !== "running") values.splice(runningIndex, 1);
  values.push(next);
  return values;
}

function validateConditionResources(spec) {
  if (!spec?.workingDirectory) return;
  let stats;
  try {
    stats = statSync(spec.workingDirectory);
  } catch (error) {
    operationError("CONDITION_WORKING_DIRECTORY_INVALID", `Condition working directory is unavailable: ${error.message}`);
  }
  if (!stats.isDirectory()) {
    operationError("CONDITION_WORKING_DIRECTORY_INVALID", "Condition workingDirectory must identify a directory.");
  }
}

export function processObservationFromPs(output, spec) {
  const line = String(output ?? "").trim();
  if (!line) {
    return {
      state: "exited",
      reason: "process_disappeared",
      exitStatus: { kind: "unknown", code: null, signal: null }
    };
  }
  const fields = line.match(/^(.*\d{4})\s+(\S+)\s+(\d+)$/);
  if (!fields) {
    return {
      state: "indeterminate",
      errorCode: "PROCESS_INSPECTION_FAILED",
      errorMessage: `Unexpected ps output for PID ${spec.pid}.`
    };
  }
  const [, startText, status, rawWaitStatusText] = fields;
  if (spec.expectedStartTime) {
    const observedStart = new Date(startText);
    if (Number.isFinite(observedStart.getTime())
      && Math.abs(observedStart.getTime() - new Date(spec.expectedStartTime).getTime()) > 1_000) {
      return {
        state: "indeterminate",
        errorCode: "PROCESS_IDENTITY_MISMATCH",
        errorMessage: `PID ${spec.pid} now belongs to a different process.`
      };
    }
  }
  if (!status.startsWith("Z")) return { state: "running", status, startedAt: new Date(startText).toISOString() };

  // macOS/BSD ps exposes the wait(2) status as xstat while a terminated
  // process remains observable as a zombie. Decode it before the parent
  // reaps the process; a later ESRCH is deliberately recorded as unknown.
  const rawWaitStatus = Number(rawWaitStatusText);
  const signal = rawWaitStatus & 0x7f;
  const exitCode = (rawWaitStatus >> 8) & 0xff;
  const normal = signal === 0;
  return {
    state: "exited",
    reason: normal ? "process_normal_exit" : "process_abnormal_termination",
    exitStatus: {
      kind: normal ? "normal" : "abnormal",
      code: normal ? exitCode : null,
      signal: normal ? null : signal,
      rawWaitStatus
    }
  };
}

function stableId(prefix, ...parts) {
  return `${prefix}:${createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32)}`;
}

function attachRuns(tasks, runsByAutomationId) {
  return tasks.map((task) => ({ ...task, runs: runsByAutomationId.get(task.automationId) ?? [] }));
}

function roundedMilliseconds(value) {
  return Math.round(value * 1000) / 1000;
}

function operationError(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}
