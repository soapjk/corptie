import { processObservationFromPs } from "../src/runtime/system/processes.mjs";
import { createRuntimeAgentWorkQueue } from "../src/runtime/runtimeAgentWorkQueue.mjs";
import { testWorkerAt } from "./helpers/testWorkerAt.mjs";
import { SessionMailboxService } from "../src/application/sessionMailboxService.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  executeConditionScript,
  ScheduledSessionTaskService,
} from "../src/application/scheduledSessionTaskService.mjs";
import { createScheduledSessionRouteResolver } from "../src/application/scheduledSessionRoute.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-scheduled-session-"));
  const dbPath = join(directory, "corptie.sqlite");
  const store = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
  await store.initialize();
  store.upsertSession({
    id: "session:stable",
    title: "Stable",
    agent: "Agent",
    provider: "codex-app-server",
    status: "complete"
  });
  store.createLogicalSessionRoute({
    logicalSessionId: "logical:stable",
    legacySessionId: "session:stable",
    providerThreadId: "provider:old",
    providerSessionId: "provider:old",
    providerId: "codex-app-server",
    boundCwd: directory,
    title: "Stable"
  });
  const core = new CollaborationCore(store);
  core.registerAgent({ agentId: "agent:owner", name: "Owner" });
  core.registerAgent({ agentId: "agent:other", name: "Other" });
  core.bindSession({ agentId: "agent:owner", sessionId: "session:stable" });
  let current = new Date("2026-08-22T12:00:00.000Z");
  let authorizationActive = true;
  const queued = [];
  const service = new ScheduledSessionTaskService({
    store: projectWorkspaceTestStore(store),
    environment: options.environment ?? "development",
    now: () => new Date(current),
    missedGraceMs: options.missedGraceMs ?? 2_000,
    leaseOwner: options.leaseOwner ?? "scheduler:test",
    leaseMs: options.leaseMs,
    authorize: ({ actor, logicalSessionId }) => {
      if (!authorizationActive || !["logical:stable","user:local-macos"].includes(actor.id) || logicalSessionId !== "logical:stable") {
        const error = new Error("forbidden");
        error.code = "AUTHORIZATION_REVOKED";
        throw error;
      }
      return { projectId: null };
    },
    resolveRoute: createScheduledSessionRouteResolver({ store, collaborationCore: core }),
    enqueue: options.enqueue ?? ((work) => {
      const result = store.enqueueAgentTaskWithResult(work);
      if (result.inserted) queued.push(work);
      return result;
    }),
    activate: options.activate,
    notify: options.notify,
    evaluateCondition: options.evaluateCondition,
    inspectProcess: options.inspectProcess
  });
  const createWithoutDefaults = service.create.bind(service);
  service.create = (input, actor) => createWithoutDefaults({
    ...input,
    name: input.name ?? "Test automation"
  }, actor);
  return {
    directory, dbPath, store, core, service, queued,
    actor: { type: "session", id: "logical:stable" },
    setNow(value) { current = new Date(value); },
    advance(ms) { current = new Date(current.getTime() + ms); },
    revokeAuthorization() { authorizationActive = false; },
    createWithoutDefaults
  };
}

async function cleanup(value) {
  await value.service.stop();
  await value.store.close();
  await rm(value.directory, { recursive: true, force: true });
}

test("scoped scheduled-task reads distinguish empty results from revoked authorization", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.service.list({ logicalSessionId: "logical:stable", status: "active" }, f.actor), []);
    f.revokeAuthorization();
    await assert.rejects(() => f.service.list({ logicalSessionId: "logical:stable", status: "active" }, f.actor),
      { code: "AUTHORIZATION_REVOKED" });
    assert.deepEqual(await f.service.list({}, f.actor), []);
  } finally { await cleanup(f); }
});

test("overview counts history without embedding runs and respects authorization", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({ logicalSessionId: "logical:stable", message: "check",
      scheduleType: "once", runAt: "2026-08-22T12:01:00Z" }, f.actor);
    const overview = () => f.service.list({ overview: true, includeRuns: true }, f.actor);
    assert.equal((await overview())[0].historyCount, 0);
    await f.service.runNow(task.automationId, f.actor);
    const [summary] = await overview();
    assert.equal(summary.historyCount, 1);
    assert.equal(summary.runs, undefined);
    assert.equal((await f.service.get(task.automationId, f.actor)).runs.length, 1);
    f.revokeAuthorization();
    assert.deepEqual(await overview(), []);
  } finally { await cleanup(f); }
});

test("cancelling a queued instruction cancels its run, not completes it", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({logicalSessionId: "logical:stable", message: "check",
      scheduleType: "once", runAt: "2026-08-22T12:01:00Z"}, f.actor);
    await f.service.runNow(task.automationId, f.actor);
    const operation = f.queued[0];
    assert.equal(operation.source.automationName, "Test automation");
    const cancelled = f.store.cancelQueuedUserAgentTask(operation.sessionId, operation.operationId);
    const result = await f.service.handleAgentWorkEvent("AgentWorkCompleted", cancelled);
    assert.equal(result.status, "cancelled");
    assert.ok(result.completedAt);
    assert.equal((await f.service.handleAgentWorkEvent("AgentWorkStarted", operation)).status, "cancelled");
  } finally { await cleanup(f); }
});

test("collection and run-history queries use their covering sort indexes", async () => {
  const f = await fixture();
  try {
    const taskPlan = f.store.selectAll(
      `EXPLAIN QUERY PLAN SELECT * FROM session_automations
       WHERE environment = ? AND logical_session_id = ?
       ORDER BY created_at DESC, automation_id ASC`,
      ["development", "logical:stable"]
    ).map((row) => row.detail).join("\n");
    const allTasksPlan = f.store.selectAll(
      `EXPLAIN QUERY PLAN SELECT * FROM session_automations
       WHERE environment = ? ORDER BY created_at DESC, automation_id ASC`,
      ["development"]
    ).map((row) => row.detail).join("\n");
    const runPlan = f.store.selectAll(
      `EXPLAIN QUERY PLAN SELECT * FROM scheduled_session_runs
       WHERE automation_id = ? ORDER BY created_at DESC LIMIT ?`,
      ["scheduled_task:none", 100]
    ).map((row) => row.detail).join("\n");
    assert.match(taskPlan, /SEARCH session_automations USING (?:COVERING )?INDEX \S+ \(environment=\? AND logical_session_id=\?\)/);
    assert.doesNotMatch(taskPlan, /SCAN session_automations|USE TEMP B-TREE/);
    assert.match(allTasksPlan, /SEARCH session_automations USING (?:COVERING )?INDEX \S+ \(environment=\?\)/);
    assert.doesNotMatch(allTasksPlan, /SCAN session_automations|USE TEMP B-TREE/);
    assert.match(runPlan, /SEARCH scheduled_session_runs USING (?:COVERING )?INDEX \S+ \(automation_id=\?\)/);
    assert.doesNotMatch(runPlan, /SCAN scheduled_session_runs|USE TEMP B-TREE/);
  } finally {
    await cleanup(f);
  }
});

test("validates time zones, schedule fields, authorization, and full lifecycle operations", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.service.create({
      logicalSessionId: "logical:stable",
      message: "check",
      scheduleType: "once",
      runAt: "2026-08-22T12:01:00Z",
      timezone: "Mars/Olympus"
    }, f.actor), (error) => error.code === "INVALID_SCHEDULED_SESSION_TASK");
    await assert.rejects(() => f.service.create({
      logicalSessionId: "logical:stable",
      message: "check",
      scheduleType: "interval",
      intervalSeconds: 60
    }, { type: "session", id: "logical:other" }), (error) => error.code === "AUTHORIZATION_REVOKED");

    const created = await f.service.create({
      logicalSessionId: "logical:stable",
      message: { text: "check", payload: { report: true } },
      scheduleType: "interval",
      intervalSeconds: 60,
      timezone: "Asia/Shanghai"
    }, f.actor);
    assert.equal(created.logicalSessionId, "logical:stable");
    assert.equal(created.intervalSeconds, 60);
    assert.equal(created.environment, "development");
    assert.equal((await f.service.list({}, f.actor)).length, 1);

    await assert.rejects(() => f.service.pause(created.automationId, f.actor),
      (error) => error.code === "TASK_PAUSE_UNSUPPORTED");
    const updated = await f.service.update(created.automationId, {
      intervalSeconds: 120,
      resourceVersion: created.resourceVersion
    }, f.actor);
    assert.equal(updated.intervalSeconds, 120);
    for (const operation of ["runNow", "resume"]) {
      await assert.rejects(f.service[operation](created.automationId, f.actor, { expectedResourceVersion: created.resourceVersion }),
        { code: "AUTOMATION_CHANGED" });
    }
    assert.equal(f.queued.length, 0);
    await assert.rejects(() => f.service.update(created.automationId, {
      intervalSeconds: 180,
      resourceVersion: created.resourceVersion
    }, f.actor), (error) => error.code === "RESOURCE_VERSION_CONFLICT");
    const immediate = await f.service.runNow(created.automationId, f.actor);
    assert.equal(immediate.status, "queued");
    assert.equal(f.store.getScheduledSessionTask(created.automationId).status, "active");
    const performance = [];
    f.service.observeListPerformance = (measurement) => performance.push(measurement);
    const [enriched] = await f.service.list({ includeRuns: true, requestId: "request:test" }, f.actor);
    assert.deepEqual(enriched.runs, f.store.listScheduledSessionRuns(created.automationId));
    assert.equal(enriched.runs.length, 1);
    assert.equal(performance[0].requestId, "request:test");
    assert.equal(performance[0].includeRuns, true);
    assert.equal(performance[0].phases.taskQueryMs >= 0, true);
    assert.equal(performance[0].phases.runQueryMs >= 0, true);
    const cancelled = await f.service.cancel(created.automationId, f.actor);
    assert.equal(cancelled.status, "cancelled");
    assert.ok((await f.service.get(created.automationId, f.actor)).events.length >= 3);
  } finally {
    await cleanup(f);
  }
});

test("a newly created Automation runs immediately through the production route and exposes its queued result", async () => {
  const f = await fixture();
  try {
    const created = await f.service.create({
      automationId: "automation:immediate",
      logicalSessionId: "logical:stable",
      name: "Immediate production-route check",
      message: "run immediately",
      scheduleType: "interval",
      intervalSeconds: 300
    }, f.actor);

    const run = await f.service.runNow(created.automationId, f.actor);
    assert.equal(run.status, "queued");
    assert.equal(run.triggerKind, "manual");
    assert.equal(run.triggerReason, "run_now");
    assert.equal(run.agentOperationId, f.queued[0].operationId);
    const operation = f.store.getAgentTask(run.agentOperationId);
    assert.equal(created.automationId, "automation:immediate");
    assert.equal(run.automationId, created.automationId);
    assert.equal(operation.source.automationId, created.automationId);
    assert.equal(operation.source.scheduledRunId, run.runId);
    assert.equal(operation.sessionId, "session:stable");
    assert.equal(new Set([created.automationId, created.logicalSessionId, operation.sessionId,
      run.runId, operation.operationId, operation.source.deliveryId]).size, 6);
    const stored = f.store.selectOne(
      "SELECT automation_id, agent_operation_id, action_results_json FROM scheduled_session_runs WHERE run_id=?", [run.runId]);
    assert.equal(stored.automation_id, created.automationId);
    assert.equal(stored.agent_operation_id, operation.operationId);
    const [result] = JSON.parse(stored.action_results_json);
    assert.equal(result.agentOperationId, operation.operationId);
    assert.equal(result.deliveryId, operation.source.deliveryId);
    await f.service.eventWrites.get(created.automationId);
    const event = f.store.listScheduledSessionEvents(created.automationId)
      .find(record => record.type === "ScheduledSessionDeliveryCommitted");
    assert.equal(event.automationId, created.automationId);
    assert.equal(event.payload.agentOperationId, run.agentOperationId);
    assert.equal(event.payload.deliveryId, operation.source.deliveryId);
    for (const value of [created, run, operation, operation.source, result, event, event.payload]) {
      for (const key of ["taskId", "agentTaskId", "scheduledTaskId"]) assert.equal(Object.hasOwn(value, key), false);
    }
    assert.deepEqual(run.stages.map((value) => value.name), [
      "trigger", "authorization", "routing", "action:0:queueSessionMessage", "dispatch"
    ]);
    const [visible] = await f.service.list({ includeRuns: true }, f.actor);
    assert.equal(visible.status, "active");
    assert.equal(visible.lastRunStatus, "queued");
    assert.equal(visible.runs[0].runId, run.runId);
  } finally {
    await cleanup(f);
  }
});

test("expiration is optional and accepts at most one valid deadline after the first run", async () => {
  const f = await fixture();
  try {
    const input = { logicalSessionId: "logical:stable", message: "once", scheduleType: "after", delaySeconds: 10 };
    const once = await f.service.create(input, f.actor);
    assert.equal(once.expiresAt, null);
    for (const invalid of [
      { expiresAt: "invalid" }, { expiresAfterSeconds: 0 }, { expiresAfterSeconds: 10 },
      { expiresAt: "2026-08-22T11:59:00Z" },
      { expiresAt: "2026-08-22T13:00:00Z", expiresAfterSeconds: 60 }
    ]) {
      await assert.rejects(f.service.create({ ...input, ...invalid }, f.actor), { code: "INVALID_SCHEDULED_SESSION_TASK" });
      await assert.rejects(f.service.update(once.automationId, invalid, f.actor), { code: "INVALID_SCHEDULED_SESSION_TASK" });
    }

    await assert.rejects(() => f.createWithoutDefaults({
      logicalSessionId: "logical:stable", message: "missing title", scheduleType: "after",
      delaySeconds: 10, expiresAfterSeconds: 60
    }, f.actor), (error) => error.code === "INVALID_SCHEDULED_SESSION_TASK"
      && error.field === "name" && /required/.test(error.message));

    const absolute = await f.service.create({
      logicalSessionId: "logical:stable", message: "absolute", scheduleType: "after", delaySeconds: 10,
      expiresAt: "2026-08-22T13:00:00+00:00"
    }, f.actor);
    assert.equal(absolute.expiresAt, "2026-08-22T13:00:00.000Z");
    assert.equal(absolute.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

    const countdown = await f.service.create({
      logicalSessionId: "logical:stable", message: "countdown", scheduleType: "after", delaySeconds: 10,
      expiresAfterSeconds: 3600, timezone: "Asia/Shanghai"
    }, f.actor);
    assert.equal(countdown.expiresAt, "2026-08-22T13:00:00.000Z");
    assert.equal(countdown.createdAt, "2026-08-22T12:00:00.000Z");
    assert.equal(new Date(countdown.expiresAt) - new Date(countdown.createdAt), 3_600_000);
    assert.equal(f.store.getScheduledSessionTask(countdown.automationId).expiresAt, countdown.expiresAt);
  } finally {
    await cleanup(f);
  }
});

test("intervals keep their cadence when a deadline is added, retained, removed or reached", async () => {
  const f = await fixture();
  try {
    const plan = await f.service.create({
      logicalSessionId: "logical:stable", message: "repeat", scheduleType: "interval", intervalSeconds: 60
    }, f.actor);
    const read = () => f.store.getScheduledSessionTask(plan.automationId);
    const edit = patch => f.service.update(plan.automationId, patch, f.actor);
    assert.equal(plan.expiresAt, null);
    f.advance(60_000);
    await f.service.tick();
    assert.equal(f.queued.length, 1);
    const next = read().nextRunAt;
    assert.equal(next, "2026-08-22T12:02:00.000Z");
    const bounded = await edit({ expiresAfterSeconds: 90 });
    assert.equal(bounded.nextRunAt, next);
    assert.equal((await edit({ name: "Renamed" })).expiresAt, bounded.expiresAt);
    assert.equal((await edit({ expiresAt: next })).nextRunAt, null);
    const unbounded = await edit({ expiresAt: null });
    assert.equal(unbounded.nextRunAt, next);
    assert.equal(unbounded.expiresAt, null);
    await f.service.tick();
    assert.equal(f.queued.length, 1);
    f.advance(60_000);
    await f.service.tick();
    assert.equal(f.queued.length, 2);
    await edit({ expiresAfterSeconds: 61 });
    f.advance(60_000);
    await f.service.tick();
    assert.equal(f.queued.length, 3);
    assert.equal(read().nextRunAt, null);
    f.advance(1_000);
    await f.service.tick();
    assert.equal(read().status, "expired");
    assert.equal(f.queued.length, 3);
  } finally { await cleanup(f); }
});

test("an unbounded interval stays visible and runs across years until explicitly cancelled", async () => {
  const f = await fixture();
  try {
    const plan = await f.service.create({
      logicalSessionId: "logical:stable", scheduleType: "interval", intervalSeconds: 3600,
      actions: [{ type: "activateSession" }]
    }, f.actor);
    const read = () => f.store.getScheduledSessionTask(plan.automationId);
    f.setNow("2045-01-01T00:00:00.000Z");
    assert.deepEqual((await f.service.list({ status: "active" }, f.actor)).map(t => t.automationId), [plan.automationId]);
    assert.deepEqual(await f.service.list({ status: "expired" }, f.actor), []);
    await f.service.tick();
    assert.equal(read().nextRunAt, "2045-01-01T01:00:00.000Z");
    f.advance(3_600_000);
    await f.service.tick();
    assert.equal(read().nextRunAt, "2045-01-01T02:00:00.000Z");
    assert.equal(read().expiresAt, null);
    await f.service.cancel(plan.automationId, f.actor);
    f.advance(3_600_000);
    await f.service.tick();
    assert.equal(read().status, "cancelled");
    assert.equal(read().nextRunAt, null);
    assert.equal(f.store.listScheduledSessionRuns(plan.automationId).filter(run => run.status === "completed").length, 2);
  } finally { await cleanup(f); }
});

test("expiration is persisted, transitions before trigger evaluation, and permits five task states", async () => {
  let observations = 0;
  const f = await fixture({ evaluateCondition: async () => {
    observations += 1;
    return { state: "matched", exitCode: 0, stdout: "", stderr: "" };
  } });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "do not run", scheduleType: "condition",
      condition: { script: "true" }, expiresAfterSeconds: 10
    }, f.actor);
    f.advance(10_000);
    await f.service.tick();
    const expired = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(expired.status, "expired");
    assert.equal(expired.nextRunAt, null);
    assert.equal(observations, 0);
    assert.equal(f.queued.length, 0);
    assert.equal((await f.service.get(task.automationId, f.actor)).status, "expired");
    const schema = f.store.selectOne(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_automations'"
    ).sql;
    assert.match(schema, /status IN \('active', 'cancelled', 'completed', 'expired', 'error'\)/);

    const unbounded = await f.service.create({
      logicalSessionId: "logical:stable", message: "persist", scheduleType: "interval", intervalSeconds: 60
    }, f.actor);
    await f.store.close();
    const reopened = new CorptieStore({ dbPath: f.dbPath, configPath: join(f.directory, "reopened.json") });
    await reopened.initialize();
    f.store = reopened;
    assert.equal(reopened.getScheduledSessionTask(unbounded.automationId).expiresAt, null);
    assert.equal(reopened.getScheduledSessionTask(unbounded.automationId).nextRunAt, unbounded.nextRunAt);
    assert.equal(reopened.getScheduledSessionTask(task.automationId).status, "expired");
    assert.equal(reopened.getScheduledSessionTask(task.automationId).expiresAt, "2026-08-22T12:00:10.000Z");
  } finally {
    await cleanup(f);
  }
});

test("one-time and interval due runs enqueue stable work without interrupting a busy Session", async () => {
  const f = await fixture();
  try {
    f.store.enqueueAgentTask({
      operationId: "busy", agentId: "agent:owner", sessionId: "session:stable",
      kind: "user", priority: 100, text: "busy", source: {}, createdAt: "2026-08-22T11:59:00Z"
    });
    f.store.claimAgentTask("busy");
    const once = await f.service.create({
      logicalSessionId: "logical:stable", message: "wake once", scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z", timezone: "UTC"
    }, f.actor);
    f.advance(1_000);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(once.automationId).status, "completed");
    await assert.rejects(() => f.service.cancel(once.automationId, f.actor),
      (error) => error.code === "TASK_NOT_MUTABLE");
    assert.equal(f.queued.length, 1);
    assert.equal(f.store.getAgentTask(f.queued[0].operationId).status, "queued");
    assert.equal(f.store.getRunningAgentTaskForSession("session:stable").operationId, "busy");

    const interval = await f.service.create({
      logicalSessionId: "logical:stable", message: "wake interval", scheduleType: "interval",
      runAt: "2026-08-22T12:00:02Z", intervalSeconds: 10, timezone: "UTC"
    }, f.actor);
    f.advance(1_000);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(interval.automationId).nextRunAt, "2026-08-22T12:00:12.000Z");
    assert.equal(f.store.getScheduledSessionTask(once.automationId).status, "completed");
  } finally {
    await cleanup(f);
  }
});

test("delivery resolves the latest Provider binding after a Provider switch", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "route latest", scheduleType: "once",
      runAt: "2026-08-22T12:00:05Z", timezone: "UTC"
    }, f.actor);
    const before = f.store.getLogicalSession("logical:stable");
    f.store.beginWorkspaceTransition({
      transitionId: "transition:provider",
      logicalSessionId: "logical:stable",
      transitionKind: "provider",
      targetProviderId: "claude-sdk",
      targetCwd: f.directory,
      sourceRoutingVersion: before.routingVersion,
      phase: "waitingForTurn",
      strategy: "fork"
    });
    f.store.commitWorkspaceTransition("transition:provider", {
      providerThreadId: "provider:new",
      providerSessionId: "provider:new",
      providerId: "claude-sdk",
      boundCwd: f.directory,
      sessionProjection: {
        status: "complete",
        external: { provider: "claude-sdk", threadId: "provider:new", sessionId: "provider:new" }
      }
    });
    f.advance(5_000);
    await f.service.tick();
    const run = f.store.listScheduledSessionRuns(task.automationId).find((entry) => entry.status === "queued");
    assert.equal(run.providerSessionId, "provider:new");
    assert.equal(run.routingVersion, 2);
    assert.equal(run.bindingId, f.store.getLogicalSession("logical:stable").activeBinding.bindingId);
  } finally {
    await cleanup(f);
  }
});

test("delivery resolves the latest binding after a Workspace transition", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "route workspace", scheduleType: "once",
      runAt: "2026-08-22T12:00:05Z", timezone: "UTC"
    }, f.actor);
    const before = f.store.getLogicalSession("logical:stable");
    const targetCwd = join(f.directory, "next-workspace");
    f.store.beginWorkspaceTransition({
      transitionId: "transition:workspace",
      logicalSessionId: "logical:stable",
      targetCwd,
      sourceRoutingVersion: before.routingVersion,
      phase: "waitingForTurn",
      strategy: "fork"
    });
    f.store.commitWorkspaceTransition("transition:workspace", {
      providerThreadId: "provider:workspace-new",
      providerSessionId: "provider:workspace-new",
      providerId: "test-provider",
      boundCwd: targetCwd
    });
    f.advance(5_000);
    await f.service.tick();
    const run = f.store.listScheduledSessionRuns(task.automationId).find((entry) => entry.status === "queued");
    const after = f.store.getLogicalSession("logical:stable");
    assert.equal(run.providerSessionId, "provider:workspace-new");
    assert.equal(run.bindingId, after.activeBinding.bindingId);
    assert.equal(run.routingVersion, after.routingVersion);
    assert.equal(after.activeBinding.boundCwd, targetCwd);
  } finally {
    await cleanup(f);
  }
});

test("a message enqueue failure ends this occurrence without consuming the next interval", async () => {
  const f = await fixture();
  const scheduled = [];
  f.service.enqueue = work => {
    scheduled.push(work.source.scheduledFor);
    if (scheduled.length === 1) throw Object.assign(new Error("inbox unavailable"), {code:"STORE_QUEUE_FULL"});
    return f.store.enqueueAgentTaskWithResult(work);
  };
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "one per interval", scheduleType: "interval",
      runAt: "2026-08-22T12:00:01Z", intervalSeconds: 10, maxRetries: 3, timezone: "UTC"
    }, f.actor);
    f.advance(1000);
    await f.service.tick();
    const first = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(first.lastRunStatus, "failed");
    assert.equal(first.lastErrorMessage, "inbox unavailable");
    assert.equal(first.pendingScheduledFor, null);
    assert.equal(first.retryCount, 0);
    assert.equal(first.nextRunAt, "2026-08-22T12:00:11.000Z");
    f.advance(2000);
    await f.service.tick();
    assert.equal(scheduled.length, 1);
    f.advance(8000);
    await f.service.tick();
    assert.deepEqual(scheduled, ["2026-08-22T12:00:01.000Z", "2026-08-22T12:00:11.000Z"]);
    assert.equal(f.store.getScheduledSessionTask(task.automationId).lastRunStatus, "queued");
  } finally { await cleanup(f); }
});

test("a one-time message reports an enqueue error without scheduling a second attempt", async () => {
  let attempts = 0;
  const f = await fixture({enqueue: () => {
    attempts++;
    throw Object.assign(new Error("queue timeout"), {code:"STORE_QUEUE_TIMEOUT"});
  }});
  try {
    const task = await f.service.create({
      logicalSessionId:"logical:stable", message:"once", scheduleType:"once",
      runAt:"2026-08-22T12:00:01Z", timezone:"UTC"
    }, f.actor);
    f.advance(1000);
    await f.service.tick();
    f.advance(60000);
    await f.service.tick();
    const stored = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(attempts, 1);
    assert.equal(stored.status, "error");
    assert.equal(stored.lastRunStatus, "failed");
    assert.equal(stored.lastErrorCode, "STORE_QUEUE_TIMEOUT");
    assert.equal(stored.lastErrorMessage, "queue timeout");
    assert.equal(stored.retryCount, 0);
    await f.service.stop();
    const event = f.store.listScheduledSessionEvents(task.automationId).find(item => item.type === "ScheduledSessionRunFailed");
    assert.equal(event.payload.willRetry, false);
  } finally { await cleanup(f); }
});

test("missed schedules coalesce once, survive restart, and a lost receipt is read without a second enqueue", async () => {
  const f = await fixture({ missedGraceMs: 500 });
  let attempts = 0;
  f.service.enqueue = (work) => {
    const result = f.store.enqueueAgentTaskWithResult(work);
    if (++attempts === 1) {
      const error = new Error("receipt lost");
      error.code = "RECEIPT_LOST";
      throw error;
    }
    return result;
  };
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "recover", scheduleType: "once",
      runAt: "2026-08-22T11:00:00Z", timezone: "UTC"
    }, f.actor);
    await f.service.tick();
    assert.equal(f.store.listScheduledSessionRuns(task.automationId).some((run) => run.status === "missed"), true);
    assert.equal(f.store.getScheduledSessionTask(task.automationId).lastRunStatus, "queued");
    f.advance(2_000);
    await f.service.tick();
    assert.equal(attempts, 1);
    const work = f.store.listAgentTasksForSession("session:stable")
      .filter((item) => item.source.type === "scheduled_session_task");
    assert.equal(work.length, 1);
    assert.match(work[0].source.deliveryId, /^scheduled_delivery:/);
    assert.equal(f.store.getScheduledSessionTask(task.automationId).status, "completed");

    const interval = await f.service.create({
      logicalSessionId: "logical:stable", message: "recover interval", scheduleType: "interval",
      runAt: "2026-08-22T10:00:00Z", intervalSeconds: 10, timezone: "UTC"
    }, f.actor);
    await f.service.tick();
    const intervalRuns = f.store.listScheduledSessionRuns(interval.automationId);
    assert.equal(intervalRuns.filter((run) => run.status === "missed").length, 1);
    assert.equal(intervalRuns.filter((run) => run.status === "queued").length, 1);
    assert.equal(new Date(f.store.getScheduledSessionTask(interval.automationId).nextRunAt) > f.service.now(), true);

    // Drain the service's asynchronous audit writes before reopening the store.
    await f.service.stop();
    await f.store.close();
    const reopened = new CorptieStore({ dbPath: f.dbPath, configPath: join(f.directory, "config.json") });
    await reopened.initialize();
    f.store = reopened;
    assert.equal(reopened.getScheduledSessionTask(task.automationId).status, "completed");
    assert.equal(reopened.listScheduledSessionRuns(task.automationId).length >= 2, true);
    assert.equal(reopened.listScheduledSessionEvents(task.automationId)
      .some((event) => event.type === "ScheduledSessionDeliveryDeduplicated"), true);
    assert.equal(reopened.getScheduledSessionTask(interval.automationId).expiresAt, null);
    assert.equal(reopened.getScheduledSessionTask(interval.automationId).status, "active");
  } finally {
    await cleanup(f);
  }
});

test("a committed one-time delivery timing out downstream never reactivates or redelivers the task", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      name: "PolyMarket实时套利，小资金实盘跑通 1 equivalent",
      logicalSessionId: "logical:stable",
      message: "single-cycle acceptance check",
      scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z",
      timeoutSeconds: 1,
      timezone: "UTC"
    }, f.actor);
    f.advance(1_000);
    await f.service.tick();
    let stored = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(stored.status, "completed");
    assert.equal(stored.nextRunAt, null);
    assert.equal(f.queued.length, 1);

    f.advance(1_001);
    await f.service.tick();
    stored = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(stored.status, "completed");
    assert.equal(stored.nextRunAt, null);
    assert.equal(stored.retryCount, 0);
    assert.equal(f.queued.length, 1);
    assert.equal(f.store.listScheduledSessionRuns(task.automationId).length, 1);
    // The scheduler persists audit events asynchronously after tick returns.
    await f.service.eventWrites.get(task.automationId);
    const timeoutEvent = f.store.listScheduledSessionEvents(task.automationId)
      .find((event) => event.payload.retrySuppressed === "delivery_already_committed");
    assert.ok(timeoutEvent);
    assert.equal(timeoutEvent.payload.scheduledFor, "2026-08-22T12:00:01.000Z");
    assert.equal(timeoutEvent.payload.agentOperationId, f.queued[0].operationId);
    assert.equal(timeoutEvent.payload.deliveryId, f.queued[0].source.deliveryId);
    assert.match(timeoutEvent.payload.deliveryId, /^scheduled_delivery:/);

    f.advance(60_000);
    await f.service.tick();
    assert.equal(f.queued.length, 1);
  } finally {
    await cleanup(f);
  }
});

async function automationQueueFixture(t) {
  const f = await fixture({ enqueue: work => new SessionMailboxService({ store: f.store }).enqueueExternalOperation(work) });
  t.after(() => cleanup(f));
  const paths = { dbPath: f.dbPath, configPath: join(f.directory, "config.json"), dataRoot: f.directory };
  const task = await f.service.create({ logicalSessionId: "logical:stable", message: "check",
    scheduleType: "once", runAt: "2026-08-22T12:00:01Z", timeoutSeconds: 1, timezone: "UTC" }, f.actor);
  f.advance(1000);
  await f.service.tick();
  await f.service.eventWrites.get(task.automationId);
  const [run] = f.store.listScheduledSessionRuns(task.automationId);
  return { f, paths, task, run, work: f.store.getAgentTask(run.agentOperationId) };
}

test("automation dispatch SQL budget: validation shares the existing run lookup", async t => {
  const { f, paths, task, run, work } = await automationQueueFixture(t);
  f.store.updateScheduledSessionTask(task.automationId, { sourceType: "user", sourceId: "user:local-macos" });
  f.store.updateScheduledSessionRun(run.runId, { deadlineAt: new Date(Date.now() + 60000).toISOString() });
  const sqlCounts = new Int32Array(new SharedArrayBuffer(8));
  const writerGate = new Int32Array(new SharedArrayBuffer(12));
  writerGate[0] = 2;
  const worker = new AsyncCorptieStore({ ...paths, readConcurrency: 1,
    createWorker: data => testWorkerAt(new URL("./fixtures/messageDomainDelayedAcknowledgementWorker.mjs", import.meta.url))(
      { ...data, sqlCounts, writerGate }) });
  try {
    await worker.initialize();
    sqlCounts.fill(0);
    writerGate[2] = 0;
    assert.equal((await worker.decideRuntimeQueueOperation(work)).decision.allowed, true);
    const claimed = await worker.claimRuntimeQueueOperation(work);
    const state = await worker.readRuntimeQueueSnapshot(work.sessionId);
    const result = await worker.prepareRuntimeQueueDispatch(claimed, { observedRun: state.runIdentity });
    const cost = [...sqlCounts, writerGate[2]];
    t.diagnostic(`Automation SQL [reads, writes, writer transactions]: ${JSON.stringify(cost)}`);
    assert.equal(result.prepared, true, JSON.stringify(result.task.source.dispatchBlock));
    assert.ok(cost.every((n, i) => n > 0 && n <= [116, 9, 3][i]), JSON.stringify(cost));
  } finally { await worker.close(); }
});

for (const reason of ["timeout", "deadline", "revoked"]) {
  test(`automation ${reason} after claim releases the slot and sends the next message once`, async t => {
    const { f, paths, task, run, work } = await automationQueueFixture(t);
    const worker = new AsyncCorptieStore({ ...paths, readConcurrency: 1 });
    try {
      await worker.initialize();
      f.store.updateScheduledSessionRun(run.runId, { deadlineAt: new Date(Date.now() + 60000).toISOString() });
      const next = f.store.createUserMessageDelivery({ deliveryId: "next", messageId: "manual",
        sessionId: work.sessionId, agentId: work.agentId, binding: f.store.getLogicalSession("logical:stable").activeBinding,
        text: "continue", source: {type:"desktop"}, priority: 1 });
      const sends = [];
      const queue = createRuntimeAgentWorkQueue({ store: worker, scheduleAgentWorkDrain() {},
        providerDispatchDecision(candidate) {
          // Revoke between the real claim and final validation. The schedule
          // summary can lag behind the authoritative run record.
          if (candidate.operationId === work.operationId && candidate.status === "running") {
            if (reason === "timeout") f.store.updateScheduledSessionRun(run.runId,
              { status: "failed", errorCode: "AUTOMATION_RUN_TIMEOUT" });
            else if (reason === "deadline") f.store.updateScheduledSessionRun(run.runId, { deadlineAt: new Date(0).toISOString() });
            else f.store.updateScheduledSessionTask(task.automationId, { status: "cancelled" });
          }
          return { allowed: true };
        },
        inspectCollaborationSession: async () => "idle",
        sendUnifiedSessionMessage: async (_id, text) => {
          sends.push(text);
          return { result: { delivery: "accepted", turnId: "next-turn" } };
        } });
      queue.registerRuntimeQueuedWork(work.sessionId, work.operationId);
      queue.registerRuntimeQueuedWork(work.sessionId, next.task.operationId);
      await queue.drainAgentWork(work.sessionId);
      const ended = await worker.getAgentTask(work.operationId);
      assert.equal(ended.status, "failed");
      assert.equal(ended.source.dispatchBlock.code, reason === "revoked" ? "MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED" : "AUTOMATION_RUN_TIMEOUT");
      assert.equal(ended.source.runtimeDispatchAttempted, undefined);
      assert.equal((await worker.getMessageDelivery(work.source.deliveryId)).attemptCount, 0);
      assert.deepEqual(sends, ["continue"]);
      assert.equal((await worker.getAgentTask(next.task.operationId)).targetTurnId, "next-turn");
    } finally { await worker.close(); }
  });
}

test("restart never waits for a receipt from a claimed but unsubmitted automation", async t => {
  const { f, paths, run, work } = await automationQueueFixture(t);
  f.store.updateScheduledSessionRun(run.runId, { deadlineAt: new Date(Date.now() + 60000).toISOString() });
  f.store.claimAgentTask(work.operationId);
  const { queued } = await recoverStartupExecutionOffMainThread(paths);
  assert.deepEqual(queued, []);
  const ended = f.store.getAgentTask(work.operationId);
  assert.equal(ended.status, "failed");
  assert.equal(ended.executionEvidence.restartRecovery.code, "PROCESS_RESTART_NOT_DISPATCHED");
  assert.equal(f.store.getMessageDelivery(work.source.deliveryId).attemptCount, 0);
});

for (const scenario of ["queued", "claimed", "legacy wait", "attempted", "pending turn", "dispatch intent"]) {
  test(`expired automation before a manual message: ${scenario}`, async t => {
    const { f, paths, task } = await automationQueueFixture(t);
    f.advance(1001);
    await f.service.tick();
    const [run] = f.store.listScheduledSessionRuns(task.automationId);
    assert.equal(run.errorCode, "AUTOMATION_RUN_TIMEOUT");
    const id = run.agentOperationId;
    const work = f.store.getAgentTask(id);
    const { deliveryId, mailboxMessageId } = work.source;
    if (scenario === "queued") {
      const worker = new AsyncCorptieStore({ ...paths, readConcurrency: 1 });
      try {
        await worker.initialize();
        assert.equal(await worker.claimRuntimeQueueOperation(work), null);
        assert.equal((await worker.getAgentTask(id)).source.dispatchBlock.code, "AUTOMATION_RUN_TIMEOUT");
      } finally { await worker.close(); }
      return;
    }
    f.store.claimAgentTask(id);
    if (scenario === "attempted") f.store.updateMessageDelivery(deliveryId, { attemptCount: 1 });
    if (scenario === "pending turn") f.store.db.run("UPDATE message_deliveries SET pending_provider_turn_id=? WHERE delivery_id=?",
      ["pending-turn", deliveryId]);
    if (scenario === "dispatch intent") f.store.updateAgentTask(id, { source: { ...work.source, runtimeDispatchAttempted: true } });
    if (scenario === "legacy wait") {
      f.store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?",
        [JSON.stringify({ restartRecovery: { state: "awaiting_provider_receipt",
          code: "PROVIDER_RECEIPT_PENDING_AFTER_RESTART", deliveryId } }), id]);
      f.store.updateMessageDelivery(deliveryId, { status: "failed",
        lastError: "PROVIDER_RECEIPT_MISSING: awaiting Provider receipt after restart." });
    }
    f.store.createUserMessageDelivery({ deliveryId: "next", messageId: "manual", sessionId: work.sessionId,
      agentId: work.agentId, binding: f.store.getLogicalSession("logical:stable").activeBinding,
      text: "continue", source: { type: "remote-client", liveDispatchReserved: true } });
    const worker = new AsyncCorptieStore({ ...paths, readConcurrency: 1 });
    try {
      await worker.initialize();
      const pause = await worker.setMessageQueuePaused(work.sessionId, true, 0);
      assert.equal(pause.paused, true);
      assert.equal(pause.count, 1);
    } finally { await worker.close(); }
    for (let boot = 0; boot < 2; boot++) {
      const { queued } = await recoverStartupExecutionOffMainThread(paths);
      assert.deepEqual(queued.map(([key]) => key), ["manual"]);
      assert.equal(f.store.getAgentTask("manual").status, "queued");
      assert.equal(f.store.getMessageDelivery("next").attemptCount, 0);
      const recovered = f.store.getAgentTask(id);
      if (["attempted", "pending turn", "dispatch intent"].includes(scenario)) {
        assert.equal(recovered.executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
        assert.equal(recovered.status, "running");
      } else {
        assert.equal(recovered.executionEvidence.restartRecovery.state, "not_sent");
        assert.equal(f.store.getRunningAgentTaskForSession(work.sessionId), null);
        assert.equal(f.store.getMessageDelivery(deliveryId).status, "failed");
        assert.equal(f.store.records.sessionMailbox.byId(mailboxMessageId).disposition, "withdrawn");
      }
    }
  });
}

test("only the current scheduler enqueues when a lease expires during routing", async () => {
  const f = await fixture({ leaseMs: 100 });
  const firstClaim = Promise.withResolvers(), secondClaim = Promise.withResolvers();
  const routeGate = Promise.withResolvers();
  const route = async (logicalSessionId, task) => {
    const claim = task.leaseOwner === f.service.leaseOwner ? firstClaim : secondClaim;
    claim.resolve(task.leaseOwner);
    await routeGate.promise;
    const logical = f.store.getLogicalSession(logicalSessionId);
    return { sessionId: logical.legacySessionId, agentId: "agent:owner", binding: logical.activeBinding };
  };
  let attempts = 0;
  let committed = 0;
  const enqueue = (work) => {
    attempts += 1;
    const result = f.store.enqueueAgentTaskWithResult(work);
    if (result.inserted) committed += 1;
    return result;
  };
  f.service.resolveRoute = route;
  f.service.enqueue = enqueue;
  const second = new ScheduledSessionTaskService({
    store: projectWorkspaceTestStore(f.store),
    environment: "development",
    now: f.service.now,
    leaseOwner: "scheduler:concurrent-second",
    leaseMs: 100,
    missedGraceMs: 2_000,
    authorize: () => ({}),
    resolveRoute: route,
    enqueue
  });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "concurrent once", scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z", timezone: "UTC"
    }, f.actor);
    f.advance(1_000);
    // A single event-loop turn does not guarantee that the database Worker
    // has claimed the lease. Advance time only while routing is suspended.
    const firstTick = f.service.tick();
    assert.equal(await Promise.race([firstClaim.promise, firstTick]), f.service.leaseOwner);
    f.advance(101);
    const secondTick = second.tick();
    assert.equal(await Promise.race([secondClaim.promise, secondTick]), second.leaseOwner);
    routeGate.resolve();
    await Promise.all([firstTick, secondTick]);

    assert.equal(attempts, 1);
    assert.equal(committed, 1);
    const work = f.store.listAgentTasksForSession("session:stable")
      .filter((item) => item.source.automationId === task.automationId);
    assert.equal(work.length, 1);
    assert.equal(new Set(work.map((item) => item.source.deliveryId)).size, 1);
    // tick() queues audit writes. Both schedulers must drain their own writes
    // before reading the persisted events from the separate fixture connection.
    await Promise.all([f.service.stop(), second.stop()]);
    const events = f.store.listScheduledSessionEvents(task.automationId);
    assert.equal(events.filter((event) => event.type === "ScheduledSessionDeliveryCommitted").length, 1);
    assert.equal(events.filter((event) => event.type === "ScheduledSessionDeliveryDeduplicated").length, 0);
  } finally {
    routeGate.resolve();
    second.stop();
    await cleanup(f);
  }
});

test("identical message actions deduplicate within one run while later interval cycles still deliver", async () => {
  const f = await fixture();
  try {
    const duplicate = await f.service.create({
      logicalSessionId: "logical:stable",
      scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z",
      actions: [
        { type: "queueSessionMessage", message: "same message" },
        { type: "queueSessionMessage", message: "same message" }
      ],
      timezone: "UTC"
    }, f.actor);
    const interval = await f.service.create({
      logicalSessionId: "logical:stable", message: "next cycle", scheduleType: "interval",
      runAt: "2026-08-22T12:00:01Z", intervalSeconds: 10, timezone: "UTC"
    }, f.actor);
    f.advance(1_000);
    await f.service.tick();
    assert.equal(f.store.listAgentTasksForSession("session:stable")
      .filter((item) => item.source.automationId === duplicate.automationId).length, 1);
    const duplicateRun = f.store.listScheduledSessionRuns(duplicate.automationId)[0];
    assert.deepEqual(duplicateRun.actionResults.map((result) => result.status), ["queued", "deduplicated"]);

    const firstCycle = f.store.listAgentTasksForSession("session:stable")
      .find((item) => item.source.automationId === interval.automationId);
    assert.ok(firstCycle);
    f.advance(10_000);
    await f.service.tick();
    const intervalProject = f.store.listAgentTasksForSession("session:stable")
      .filter((item) => item.source.automationId === interval.automationId);
    assert.equal(intervalProject.length, 2);
    assert.notEqual(intervalProject[0].source.deliveryId, intervalProject[1].source.deliveryId);
    assert.equal(f.store.getScheduledSessionTask(interval.automationId).nextRunAt, "2026-08-22T12:00:21.000Z");
  } finally {
    await cleanup(f);
  }
});

test("atomic leases prevent concurrent ticks and cancellation wins the pre-delivery race", async () => {
  const f = await fixture();
  let releaseRoute, markClaimed;
  const claimed = new Promise(resolve => { markClaimed = resolve; });
  const routeGate = new Promise((resolve) => { releaseRoute = resolve; });
  f.service.resolveRoute = async (logicalSessionId) => {
    markClaimed();
    await routeGate;
    const logical = f.store.getLogicalSession(logicalSessionId);
    return { sessionId: logical.legacySessionId, agentId: "agent:owner", binding: logical.activeBinding };
  };
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "race", scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z", timezone: "UTC"
    }, f.actor);
    f.advance(1_000);
    const ticking = f.service.tick();
    // Cancel after the run has been claimed, while route resolution is suspended.
    assert.equal(await Promise.race([claimed.then(() => true), ticking.then(() => false)]), true, "Expected a claimed run");
    await f.service.cancel(task.automationId, f.actor);
    releaseRoute();
    await ticking;
    assert.equal(f.queued.length, 0);
    assert.equal(f.store.listScheduledSessionRuns(task.automationId)[0].status, "cancelled");

    const second = new CorptieStore({ dbPath: f.dbPath, configPath: join(f.directory, "second.json") });
    await second.initialize();
    const due = f.store.createScheduledSessionTask({
      automationId: "scheduled_task:lease", logicalSessionId: "logical:stable", message: { text: "lease" },
      scheduleType: "once", runAt: f.service.now().toISOString(), nextRunAt: f.service.now().toISOString(),
      timezone: "UTC", missedPolicy: "coalesce_once", sourceType: "session", sourceId: "logical:stable",
      environment: "development", expiresAt: "2026-08-23T12:00:00.000Z"
    });
    const claimAt = f.service.now().toISOString();
    const [firstClaim, secondClaim] = await Promise.all([
      Promise.resolve(f.store.claimDueScheduledSessionTasks({
        environment: "development", now: claimAt, leaseOwner: "one", leaseUntil: "2026-08-22T12:01:00Z"
      })),
      Promise.resolve(second.claimDueScheduledSessionTasks({
        environment: "development", now: claimAt, leaseOwner: "two", leaseUntil: "2026-08-22T12:01:00Z"
      }))
    ]);
    assert.equal(firstClaim.length + secondClaim.length, 1);
    assert.equal(due.automationId, "scheduled_task:lease");
    await second.close();
  } finally {
    await cleanup(f);
  }
});

test("process monitor restores polling, wakes once on termination, and records diagnostic failures", async () => {
  const observations = [
    { state: "running", status: "S" },
    { state: "indeterminate", errorCode: "PROCESS_PERMISSION_DENIED", errorMessage: "not permitted" },
    { state: "exited", reason: "process_abnormal_termination", exitStatus: { kind: "abnormal", signal: "SIGKILL", code: null } }
  ];
  const f = await fixture({ inspectProcess: async () => observations.shift() });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable",
      message: "report process",
      scheduleType: "process",
      process: { pid: 4242, pollIntervalSeconds: 1 },
      timezone: "UTC"
    }, f.actor);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(task.automationId).processState.lastObservation.state, "running");
    f.advance(1_000);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(task.automationId).lastErrorCode, "PROCESS_PERMISSION_DENIED");
    f.advance(2_000);
    await f.service.tick();
    const runs = f.store.listScheduledSessionRuns(task.automationId);
    assert.equal(runs.filter((run) => run.status === "queued").length, 1);
    assert.equal(runs[0].exitStatus.kind, "abnormal");
    assert.equal(f.store.getScheduledSessionTask(task.automationId).status, "completed");

    observations.push({
      state: "exited",
      reason: "process_normal_exit",
      exitStatus: { kind: "normal", code: 0, signal: null }
    });
    const normal = await f.service.create({
      logicalSessionId: "logical:stable",
      message: "report normal process",
      scheduleType: "process",
      process: { pid: 4243, pollIntervalSeconds: 1 },
      timezone: "UTC"
    }, f.actor);
    await f.service.tick();
    const normalRun = f.store.listScheduledSessionRuns(normal.automationId)[0];
    assert.equal(normalRun.triggerReason, "process_normal_exit");
    assert.equal(normalRun.exitStatus.code, 0);
    assert.equal(f.store.getScheduledSessionTask(normal.automationId).status, "completed");
  } finally {
    await cleanup(f);
  }
});

test("condition tasks poll scripts until exit zero, then wake exactly once with the result", async () => {
  const observations = [
    { state: "not_matched", exitCode: 1, stdout: "waiting\n", stderr: "" },
    { state: "matched", exitCode: 0, stdout: "ready\n", stderr: "" }
  ];
  const f = await fixture({ evaluateCondition: async () => observations.shift() });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable",
      message: "condition met",
      scheduleType: "condition",
      condition: {
        script: "test -f ready.flag",
        checkIntervalSeconds: 3,
        timeoutSeconds: 10,
        workingDirectory: f.directory
      },
      expiresAfterSeconds: 5,
      timezone: "UTC"
    }, f.actor);
    await f.service.tick();
    let stored = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(stored.status, "active");
    assert.equal(stored.conditionState.lastObservation.exitCode, 1);
    assert.equal(stored.nextRunAt, "2026-08-22T12:00:03.000Z");
    assert.equal(f.queued.length, 0);

    const now = f.service.now;
    await f.store.close();
    const reopened = new CorptieStore({ dbPath: f.dbPath, configPath: join(f.directory, "reopened.json") });
    await reopened.initialize();
    f.store = reopened;
    f.service = new ScheduledSessionTaskService({
      store: projectWorkspaceTestStore(reopened),
      environment: "development",
      now,
      leaseOwner: "scheduler:condition-restart",
      authorize: () => ({}),
      resolveRoute: async (logicalSessionId) => {
        const logical = reopened.getLogicalSession(logicalSessionId);
        return { sessionId: logical.legacySessionId, agentId: "agent:owner", binding: logical.activeBinding };
      },
      enqueue: (work) => {
        f.queued.push(work);
        return reopened.enqueueAgentTask(work);
      },
      evaluateCondition: async () => observations.shift()
    });
    assert.equal(reopened.getScheduledSessionTask(task.automationId).conditionState.lastObservation.exitCode, 1);
    f.advance(3_000);
    await f.service.tick();
    stored = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(stored.status, "completed");
    assert.equal(f.queued.length, 1);
    assert.equal(f.queued[0].source.triggerKind, "condition");
    assert.equal(f.queued[0].source.conditionResult.stdout, "ready\n");
    const run = f.store.listScheduledSessionRuns(task.automationId)[0];
    assert.equal(run.triggerReason, "condition_script_satisfied");
    assert.equal(run.conditionResult.exitCode, 0);

    f.advance(3_000);
    await f.service.tick();
    assert.equal(f.queued.length, 1);
    assert.equal(f.store.getScheduledSessionTask(task.automationId).status, "completed");
  } finally {
    await cleanup(f);
  }
});

test("condition script execution treats nonzero as false and does not inherit backend credentials", async () => {
  process.env.CORPTIE_TEST_SECRET = "must-not-leak";
  try {
    const falseResult = await executeConditionScript({
      script: "test \"${CORPTIE_TEST_SECRET-unset}\" = must-not-leak",
      checkIntervalSeconds: 1,
      timeoutSeconds: 2,
      workingDirectory: null
    });
    assert.equal(falseResult.state, "not_matched");
    assert.equal(falseResult.exitCode, 1);
    const trueResult = await executeConditionScript({
      script: "printf ready",
      checkIntervalSeconds: 1,
      timeoutSeconds: 2,
      workingDirectory: null
    });
    assert.deepEqual(trueResult, { state: "matched", exitCode: 0, stdout: "ready", stderr: "" });
  } finally {
    delete process.env.CORPTIE_TEST_SECRET;
  }
});

test("condition runner permits SSH /dev/null setup without granting writes elsewhere", async () => {
  const sshConfig = await executeConditionScript({
    script: "/usr/bin/ssh -n -G localhost",
    timeoutSeconds: 3,
    workingDirectory: null
  });
  assert.equal(sshConfig.state, "matched");
  assert.equal(sshConfig.exitCode, 0);
  assert.match(sshConfig.stdout, /^host localhost$/m);
  assert.doesNotMatch(sshConfig.stderr, /\/dev\/null|Operation not permitted/i);

  const sshProbe = await executeConditionScript({
    script: "/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=1 nobody@127.0.0.1 'test -f /dev/null'",
    timeoutSeconds: 3,
    workingDirectory: null
  });
  assert.ok(Number.isInteger(sshProbe.exitCode));
  assert.doesNotMatch(sshProbe.stderr, /\/dev\/null|Operation not permitted/i);

  const deniedWrite = await executeConditionScript({
    script: "printf blocked > ./condition-runner-must-not-write",
    timeoutSeconds: 3,
    workingDirectory: null
  });
  assert.equal(deniedWrite.state, "not_matched");
  assert.match(deniedWrite.stderr, /operation not permitted/i);
});

test("condition scripts never execute after creator authorization is revoked", async () => {
  let executions = 0;
  const f = await fixture({
    evaluateCondition: async () => {
      executions += 1;
      return { state: "matched", exitCode: 0, stdout: "", stderr: "" };
    }
  });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable",
      message: "must not run",
      scheduleType: "condition",
      condition: { script: "true", checkIntervalSeconds: 1 },
      timezone: "UTC"
    }, f.actor);
    f.revokeAuthorization();
    await f.service.tick();
    assert.equal(executions, 0);
    assert.equal(f.store.getScheduledSessionTask(task.automationId).status, "error");
    assert.equal(f.store.getScheduledSessionTask(task.automationId).lastErrorCode, "AUTHORIZATION_REVOKED");
    assert.equal(f.queued.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("macOS wait status distinguishes normal exit codes from abnormal signals", () => {
  assert.deepEqual(
    processObservationFromPs("Sat Aug 22 21:00:00 2026 Z 1792", { pid: 42 }),
    {
      state: "exited",
      reason: "process_normal_exit",
      exitStatus: { kind: "normal", code: 7, signal: null, rawWaitStatus: 1792 }
    }
  );
  assert.deepEqual(
    processObservationFromPs("Sat Aug 22 21:00:00 2026 Z 9", { pid: 42 }),
    {
      state: "exited",
      reason: "process_abnormal_termination",
      exitStatus: { kind: "abnormal", code: null, signal: 9, rawWaitStatus: 9 }
    }
  );
});

test("creator authorization is rechecked before delivery and revocation fails without side effects", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "must not wake", scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z", timezone: "UTC"
    }, f.actor);
    f.revokeAuthorization();
    f.advance(1_000);
    await f.service.tick();
    const failed = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(failed.status, "error");
    assert.equal(failed.lastErrorCode, "AUTHORIZATION_REVOKED");
    assert.equal(f.queued.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("deleted logical Session keeps its schedule audit and records a diagnostic terminal failure", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "must not wake", scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z", timezone: "UTC"
    }, f.actor);
    f.store.deleteLogicalSessionByLegacySessionId("session:stable");
    f.advance(1_000);
    await f.service.tick();
    const failed = f.store.getScheduledSessionTask(task.automationId);
    assert.equal(failed.status, "error");
    assert.equal(failed.lastErrorCode, "SESSION_NOT_FOUND");
    assert.equal((await f.service.get(task.automationId, f.actor)).events.at(-1).type, "ScheduledSessionRunFailed");
    // Verify the independent durable audit after the realtime projection.
    await f.service.stop();
    assert.equal(f.store.listScheduledSessionEvents(task.automationId).at(-1).type, "ScheduledSessionRunFailed");
    assert.equal(f.queued.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("Development and Production task claims and reads remain isolated even in one test database", async () => {
  const f = await fixture();
  const production = new ScheduledSessionTaskService({
    store: projectWorkspaceTestStore(f.store),
    environment: "production",
    now: f.service.now,
    authorize: () => ({}),
    resolveRoute: f.service.resolveRoute,
    enqueue: f.service.enqueue
  });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "development only", scheduleType: "once",
      runAt: "2026-08-22T12:00:01Z", timezone: "UTC"
    }, f.actor);
    assert.deepEqual(await production.list({}, f.actor), []);
    await assert.rejects(() => production.get(task.automationId, f.actor), (error) => error.code === "SCHEDULED_TASK_NOT_FOUND");
    f.advance(1_000);
    await production.tick();
    assert.equal(f.queued.length, 0);
    assert.equal(f.store.getScheduledSessionTask(task.automationId).status, "active");
  } finally {
    production.stop();
    await cleanup(f);
  }
});

test("Automation projection supports after plus ordered message, activation, and local-notification actions", async () => {
  const actionCalls = [];
  const f = await fixture({
    activate: async (value) => actionCalls.push(["activate", value]),
    notify: async (value) => actionCalls.push(["notify", value])
  });
  try {
    const task = await f.service.create({
      name: "Follow up",
      logicalSessionId: "logical:stable",
      message: "follow up now",
      scheduleType: "after",
      delaySeconds: 2,
      actions: [
        { type: "activateSession" },
        { type: "localNotification", title: "Ready", body: "Follow-up queued" }
      ],
      misfirePolicy: "fireOnce",
      maxConcurrentRuns: 2,
      timeoutSeconds: 60
    }, f.actor);
    assert.equal(task.trigger.type, "after");
    assert.equal(task.trigger.delaySeconds, 2);
    assert.deepEqual(task.actions.map((action) => action.type), [
      "queueSessionMessage", "activateSession", "localNotification"
    ]);
    assert.equal(task.policy.misfire, "fireOnce");
    assert.equal(task.risk.remoteWrite, false);
    f.advance(2_000);
    await f.service.tick();
    const run = f.store.listScheduledSessionRuns(task.automationId)[0];
    assert.equal(run.status, "queued");
    assert.deepEqual(run.actionResults.map((result) => result.status), ["queued", "requested", "requested"]);
    assert.ok(run.stages.some((value) => value.name === "authorization" && value.status === "completed"));
    assert.ok(run.stages.some((value) => value.name === "routing" && value.status === "completed"));
    assert.equal(actionCalls.length, 2);
  } finally {
    await cleanup(f);
  }
});

test("top-level message is the sole source for Session delivery alongside supplemental actions", async () => {
  const actionCalls = [];
  const f = await fixture({ activate: async (value) => actionCalls.push(value) });
  try {
    const task = await f.service.create({
      name: "Wake with a message",
      logicalSessionId: "logical:stable",
      message: "inspect the scheduled evidence",
      scheduleType: "after",
      delaySeconds: 2,
      actions: [{ type: "activateSession" }]
    }, f.actor);
    assert.deepEqual(task.actions.map((action) => action.type), ["queueSessionMessage", "activateSession"]);
    assert.equal(task.actions[0].message.text, "inspect the scheduled evidence");

    f.advance(2_000);
    await f.service.tick();

    const run = f.store.listScheduledSessionRuns(task.automationId)[0];
    assert.equal(run.status, "queued");
    assert.ok(run.agentOperationId);
    assert.equal(f.queued.length, 1);
    assert.equal(f.queued[0].text, "inspect the scheduled evidence");
    assert.deepEqual(run.actionResults.map((result) => result.status), ["queued", "requested"]);
    assert.equal(actionCalls.length, 1);
  } finally {
    await cleanup(f);
  }
});

test("omitting top-level message runs supplemental actions without queueing a Session message", async () => {
  const actionCalls = [];
  const f = await fixture({ activate: async (value) => actionCalls.push(value) });
  try {
    const task = await f.service.create({
      name: "Activate silently",
      logicalSessionId: "logical:stable",
      scheduleType: "after",
      delaySeconds: 2,
      actions: [{ type: "activateSession" }]
    }, f.actor);
    assert.deepEqual(task.actions, [{ type: "activateSession" }]);

    f.advance(2_000);
    await f.service.tick();

    const run = f.store.listScheduledSessionRuns(task.automationId)[0];
    assert.equal(run.status, "completed");
    assert.equal(run.agentOperationId, null);
    assert.equal(f.queued.length, 0);
    assert.deepEqual(run.actionResults.map((result) => result.status), ["requested"]);
    assert.equal(actionCalls.length, 1);
  } finally {
    await cleanup(f);
  }
});

test("legacy nested message cannot conflict with the top-level message", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.service.create({
      name: "Conflicting messages",
      logicalSessionId: "logical:stable",
      message: "authoritative message",
      scheduleType: "after",
      delaySeconds: 2,
      actions: [{ type: "queueSessionMessage", message: "different nested message" }]
    }, f.actor), (error) => error.code === "INVALID_SCHEDULED_SESSION_TASK" && error.field === "actions");
  } finally {
    await cleanup(f);
  }
});

test("conversation creation defaults to the authenticated Agent's current Logical Session", async () => {
  const f = await fixture();
  try {
    f.service.resolveActorLogicalSessionId = (actor) => {
      assert.deepEqual(actor, f.actor);
      return "logical:stable";
    };
    const task = await f.service.create({
      name: "Current conversation follow-up",
      scheduleType: "after",
      delaySeconds: 30,
      message: "Continue here"
    }, f.actor);
    assert.equal(task.logicalSessionId, "logical:stable");
    assert.equal(task.trigger.type, "after");
  } finally {
    await cleanup(f);
  }
});

test("canonical at, interval, processExit, and condition Trigger models persist without Provider fields", async () => {
  const f = await fixture({ inspectProcess: async () => ({
    state: "exited", reason: "process_normal_exit", exitStatus: { kind: "normal", code: 0, signal: null }
  }) });
  try {
    const at = await f.service.create({
      logicalSessionId: "logical:stable", message: "at", scheduleType: "at", runAt: "2026-08-22T12:01:00Z"
    }, f.actor);
    const interval = await f.service.create({
      logicalSessionId: "logical:stable", message: "interval", scheduleType: "interval", intervalSeconds: 30
    }, f.actor);
    const processExit = await f.service.create({
      logicalSessionId: "logical:stable", message: "process", scheduleType: "processExit", process: { pid: 99 }
    }, f.actor);
    const condition = await f.service.create({
      logicalSessionId: "logical:stable", message: "condition", scheduleType: "condition", condition: { script: "false" }
    }, f.actor);
    assert.deepEqual([at.trigger.type, interval.trigger.type, processExit.trigger.type, condition.trigger.type], [
      "at", "interval", "processExit", "condition"
    ]);
    for (const task of [at, interval, processExit, condition]) {
      assert.equal(Object.hasOwn(task.trigger, "providerId"), false);
      assert.equal(task.logicalSessionId, "logical:stable");
    }
  } finally {
    await cleanup(f);
  }
});

test("structured condition protocol returns fire/message/state and overrides the queued message", async () => {
  const f = await fixture({
    evaluateCondition: async () => ({
      state: "matched", fire: true, message: "structured wake", observerState: { revision: 7 }, exitCode: 0
    })
  });
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable",
      scheduleType: "condition",
      message: "fallback",
      condition: { script: "printf '{\"fire\":true,\"message\":\"ready\",\"state\":{}}'" }
    }, f.actor);
    await f.service.tick();
    assert.equal(f.queued[0].text, "structured wake");
    assert.deepEqual(f.store.listScheduledSessionRuns(task.automationId)[0].conditionResult.observerState, { revision: 7 });
    const actual = await executeConditionScript({
      script: "printf '{\"fire\":false,\"message\":\"waiting\",\"state\":{\"cursor\":3}}'",
      timeoutSeconds: 3,
      workingDirectory: null
    });
    assert.equal(actual.fire, false);
    assert.equal(actual.message, "waiting");
    assert.deepEqual(actual.observerState, { cursor: 3 });
  } finally {
    await cleanup(f);
  }
});

test("misfire policies support skip, fireOnce, and bounded catchUp", async () => {
  const f = await fixture({ missedGraceMs: 100 });
  try {
    const caught = await f.service.create({
      logicalSessionId: "logical:stable", message: "catch up", scheduleType: "interval",
      runAt: "2026-08-22T11:59:50Z", intervalSeconds: 2,
      misfirePolicy: "catchUp", maxCatchUpRuns: 3, backpressureLimit: 10
    }, f.actor);
    await f.service.tick();
    const caughtRuns = f.store.listScheduledSessionRuns(caught.automationId);
    assert.equal(caughtRuns.filter((run) => run.triggerReason === "misfire_catch_up").length, 3);
    assert.ok(new Date(f.store.getScheduledSessionTask(caught.automationId).nextRunAt) > f.service.now());

    const skipped = await f.service.create({
      logicalSessionId: "logical:stable", message: "skip", scheduleType: "once",
      runAt: "2026-08-22T11:00:00Z", misfirePolicy: "skip", expiresAfterSeconds: 1
    }, f.actor);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(skipped.automationId).lastRunStatus, "missed");
    assert.equal(f.store.getScheduledSessionTask(skipped.automationId).status, "active");
    f.advance(1_000);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(skipped.automationId).status, "expired");

    const skippedOnce = await f.service.create({
      logicalSessionId: "logical:stable", message: "skip", scheduleType: "once",
      runAt: "2026-08-22T11:00:00Z", misfirePolicy: "skip"
    }, f.actor);
    await f.service.tick();
    assert.equal(f.store.getScheduledSessionTask(skippedOnce.automationId).status, "completed");
    assert.equal(f.store.getScheduledSessionTask(skippedOnce.automationId).lastRunStatus, "missed");

    const fireOnce = await f.service.create({
      logicalSessionId: "logical:stable", message: "one", scheduleType: "once",
      runAt: "2026-08-22T11:00:00Z", misfirePolicy: "fireOnce"
    }, f.actor);
    await f.service.tick();
    assert.equal(f.store.listScheduledSessionRuns(fireOnce.automationId).filter((run) => run.status === "queued").length, 1);
    assert.equal(f.store.getScheduledSessionTask(fireOnce.automationId).status, "completed");
  } finally {
    await cleanup(f);
  }
});

test("read-only observer validation rejects remote, destructive, and filesystem-write scripts", async () => {
  const f = await fixture();
  try {
    for (const script of ["curl https://example.com", "rm -f flag", "printf x > flag", "python3 -c 'open(\"x\",\"w\")'"]) {
      await assert.rejects(() => f.service.create({
        logicalSessionId: "logical:stable", message: "unsafe", scheduleType: "condition",
        condition: { script }
      }, f.actor), (error) => error.code === "INVALID_SCHEDULED_SESSION_TASK");
    }
  } finally {
    await cleanup(f);
  }
});

test("read-only observer accepts only bounded SSH file probes and preserves remote exit observations", async () => {
  const observations = [
    { state: "matched", exitCode: 0, stdout: "", stderr: "" },
    { state: "not_matched", exitCode: 1, stdout: "", stderr: "remote marker missing\n" }
  ];
  const f = await fixture({ evaluateCondition: async () => observations.shift() });
  try {
    const script = "/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=8 czx@u1 'test -f /mnt/p44pro/runtime/build.exit-code'";
    const matched = await f.service.create({
      logicalSessionId: "logical:stable",
      message: "remote build ready",
      scheduleType: "condition",
      condition: { script, checkIntervalSeconds: 1 }
    }, f.actor);
    await f.service.tick();
    const completed = f.store.getScheduledSessionTask(matched.automationId);
    assert.equal(completed.status, "completed");
    assert.equal(f.store.listScheduledSessionRuns(matched.automationId)[0].conditionResult.exitCode, 0);

    const pending = await f.service.create({
      logicalSessionId: "logical:stable",
      message: "remote build pending",
      scheduleType: "condition",
      condition: { script: script.replace("test -f", "test -e"), checkIntervalSeconds: 1 }
    }, f.actor);
    await f.service.tick();
    const storedPending = f.store.getScheduledSessionTask(pending.automationId);
    assert.equal(storedPending.status, "active");
    assert.equal(storedPending.conditionState.lastObservation.exitCode, 1);
    assert.equal(storedPending.conditionState.lastObservation.stderr, "remote marker missing\n");

    for (const unsafe of [
      "/usr/bin/ssh czx@u1 'rm -f /tmp/marker'",
      "/usr/bin/ssh -o BatchMode=yes -o ProxyCommand=evil czx@u1 'test -f /tmp/marker'",
      "/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=8 czx@u1 'test -f /tmp/marker; touch /tmp/pwned'"
    ]) {
      await assert.rejects(() => f.service.create({
        logicalSessionId: "logical:stable",
        message: "unsafe ssh",
        scheduleType: "condition",
        condition: { script: unsafe }
      }, f.actor), (error) => error.code === "INVALID_SCHEDULED_SESSION_TASK");
    }
  } finally {
    await cleanup(f);
  }
});

test("the same provider-neutral Automation contract routes across Codex, Claude, and OpenClacky bindings", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "provider neutral", scheduleType: "interval", intervalSeconds: 60
    }, f.actor);
    const providers = ["codex-app-server", "claude-sdk", "openclacky"];
    const observed = [];
    for (let index = 0; index < providers.length; index += 1) {
      if (index > 0) {
        const logical = f.store.getLogicalSession("logical:stable");
        f.store.beginWorkspaceTransition({
          transitionId: `transition:contract:${index}`,
          logicalSessionId: "logical:stable",
          transitionKind: "provider",
          targetProviderId: providers[index],
          targetCwd: f.directory,
          sourceRoutingVersion: logical.routingVersion,
          phase: "waitingForTurn",
          strategy: "fork"
        });
        f.store.commitWorkspaceTransition(`transition:contract:${index}`, {
          providerThreadId: `provider:${index}`,
          providerSessionId: `provider:${index}`,
          providerId: providers[index],
          boundCwd: f.directory
        });
      }
      const run = await f.service.runNow(task.automationId, f.actor);
      observed.push({
        provider: f.store.getLogicalSession("logical:stable").activeBinding.providerId,
        providerSessionId: run.providerSessionId,
        routingVersion: run.routingVersion
      });
    }
    assert.deepEqual(observed.map((value) => value.provider), providers);
    assert.deepEqual(observed.map((value) => value.routingVersion), [1, 2, 3]);
  } finally {
    await cleanup(f);
  }
});

test("mail deposits survive queue pressure and scheduled execution deadlines still apply", async () => {
  const f = await fixture();
  try {
    const task = await f.service.create({
      logicalSessionId: "logical:stable", message: "bounded", scheduleType: "interval", intervalSeconds: 60,
      maxConcurrentRuns: 1, backpressureLimit: 1, timeoutSeconds: 2
    }, f.actor);
    f.store.createScheduledSessionRun({
      runId: "scheduled_run:running", automationId: task.automationId, runKey: `${task.automationId}:running`,
      scheduledFor: f.service.now().toISOString(), triggerKind: "manual", triggerReason: "fixture",
      status: "running", deadlineAt: "2026-08-22T12:00:10Z"
    });
    assert.equal((await f.service.runNow(task.automationId, f.actor)).status, "queued");

    f.store.updateScheduledSessionRun("scheduled_run:running", {
      status: "queued", deadlineAt: "2026-08-22T11:59:59Z"
    });
    await f.service.tick();
    const expired = f.store.getScheduledSessionRun("scheduled_run:running");
    assert.equal(expired.status, "failed");
    assert.equal(expired.errorCode, "AUTOMATION_RUN_TIMEOUT");
    assert.equal(f.store.getScheduledSessionTask(task.automationId).status, "active");
    assert.equal(f.store.getScheduledSessionTask(task.automationId).nextRunAt, "2026-08-22T12:01:00.000Z");
    assert.equal(f.store.getScheduledSessionTask(task.automationId).lastRunStatus, "queued");

    const second = await f.service.create({
      logicalSessionId: "logical:stable", message: "pressure", scheduleType: "at",
      runAt: "2026-08-22T12:01:00Z", backpressureLimit: 1
    }, f.actor);
    assert.equal((await f.service.runNow(second.automationId, f.actor)).status, "queued");
  } finally {
    await cleanup(f);
  }
});

test("background scheduler retries a transient Store lock without an unhandled rejection", async () => {
  let claims = 0;
  const warnings = [];
  const service = new ScheduledSessionTaskService({
    store: {
      listExpiredActiveScheduledSessionTasks: () => [],
      listExpiredScheduledSessionRuns: () => [],
      claimDueScheduledSessionTasks: () => {
        claims += 1;
        if (claims === 1) {
          const error = new Error("database is locked");
          error.code = "ERR_SQLITE_ERROR";
          throw error;
        }
        return [];
      }
    },
    environment: "production",
    resolveRoute: async () => ({}),
    authorize: () => ({}),
    enqueue: () => ({}),
    tickMs: 5,
    logger: { warn: (message) => warnings.push(message) }
  });

  service.start();
  try {
    const deadline = Date.now() + 500;
    while (claims < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(claims >= 2, "the interval should retry after the failed startup poll");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /source=startup.*database is locked/);
  } finally {
    service.stop();
  }
});

test("host-owned management scope persists across schedule edits without changing the original recipient", async () => {
  const f = await fixture();
  try {
    f.service.executionOwner = async () => ({ childManagementMainSessionId: "logical:main" });
    const task = await f.service.create({ logicalSessionId: "logical:stable", name: "Verification", scheduleType: "once",
      runAt: "2026-08-22T12:01:00.000Z", message: { text: "collect result" } }, f.actor);
    assert.equal(task.logicalSessionId, "logical:stable");
    assert.equal(task.policySpec.childManagementMainSessionId, "logical:main");
    const updated = await f.service.update(task.automationId, { name: "Verification updated" }, f.actor);
    assert.equal(updated.policySpec.childManagementMainSessionId, "logical:main");
  } finally { await cleanup(f); }
});

test("schedule admission rechecks revoked authorization after asynchronous execution ownership", async () => {
  const f = await fixture();
  try {
    f.service.executionOwner = async () => { f.revokeAuthorization(); return { childManagementMainSessionId: "logical:main" }; };
    await assert.rejects(f.service.create({ logicalSessionId: "logical:stable", name: "Revoked", scheduleType: "once",
      runAt: "2026-08-22T12:01:00.000Z", message: { text: "do not admit" } }, f.actor), { code: "AUTHORIZATION_REVOKED" });
    assert.deepEqual(f.store.listScheduledSessionTasks({}), []);
  } finally { await cleanup(f); }
});


test("only explicit user takeover reactivates the selected sourceless Automation", async () => {
  const f = await fixture();
  try {
    const create = () => f.service.create({ logicalSessionId: "logical:stable", scheduleType: "once",
      runAt: "2026-08-22T12:10:00Z", message: "wake" }, f.actor);
    const first = await create(), second = await create();
    f.store.db.run("UPDATE session_automations SET status='error', source_type=NULL, source_id=NULL, last_error_code='AUTOMATION_TAKEOVER_REQUIRED'");
    const user = {type: "user", id: "user:local-macos"};
    for (const operation of [() => f.service.runNow(first.automationId, user), () => f.service.resume(first.automationId, user),
      () => f.service.resume(first.automationId, f.actor, { takeover: true }), () => f.service.update(first.automationId, {}, user)]) {
      await assert.rejects(operation, {code: "AUTOMATION_TAKEOVER_REQUIRED"});
    }
    const claimed = await f.service.resume(first.automationId, user, {takeover:true});
    assert.equal(claimed.sourceType, "user");
    assert.equal(claimed.sourceId, user.id);
    assert.equal(claimed.status, "active");
    assert.equal(f.store.getScheduledSessionTask(second.automationId).status, "error");
  } finally { await cleanup(f); }
});

test("Run Now dispatches while its due-event history is pending", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const written = Promise.withResolvers();
  try {
    const task = await f.service.create({logicalSessionId:"logical:stable", message:"run",
      scheduleType:"once", runAt:"2026-08-22T15:00:00Z", timezone:"UTC"}, f.actor);
    const actual = f.service.store;
    f.service.store = new Proxy({}, { get(_target, key) {
      if (key === "recordScheduledSessionEvent") return async event => {
        if (event.type !== "ScheduledSessionTaskDue") return actual[key](event);
        await gate.promise;
        const result = await actual[key](event);
        written.resolve(result.eventId);
        return result;
      };
      return actual[key];
    }});
    await f.service.runNow(task.automationId, f.actor);
    assert.equal(f.queued.length, 1);
    const due = (await f.service.get(task.automationId, f.actor)).events.filter(event => event.type === "ScheduledSessionTaskDue");
    assert.equal(due.length, 1);
    gate.resolve();
    assert.equal(await written.promise, due[0].eventId);
  } finally { gate.resolve(); await cleanup(f); }
});

test("stop during startup discovery prevents new claims and resume opens a single timer", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let claims = 0;
  const service = new ScheduledSessionTaskService({
    store: {
      async listExpiredActiveScheduledSessionTasks() { entered.resolve(); await release.promise; return []; },
      async listExpiredScheduledSessionRuns() { return []; },
      async claimDueScheduledSessionTasks() { claims++; return []; }
    },
    environment: "development", resolveRoute() {}, authorize() {}, enqueue() {}
  });
  try {
    service.start();
    await entered.promise;
    const stopping = service.stop();
    release.resolve();
    await stopping;
    assert.equal(claims, 0);
    service.start();
    service.start();
    await service.tick();
    assert.equal(claims, 1);
  } finally { await service.stop(); }
});
