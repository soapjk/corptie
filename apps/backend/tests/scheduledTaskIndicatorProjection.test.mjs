import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { presentWorkerSessionAcceptance } from "../src/application/taskAcceptance.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-scheduled-indicator-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:owner", name: "Owner" });
  const project = store.createProject({
    id: "work:one",
    name: "ProjectOne",
    contributorAgentIds: [agent.agentId]
  });
  const worker = store.createWorkerSession({
    projectId: project.id,
    title: "TaskOne",
    mainAgentId: agent.agentId
  });
  const session = store.createSession({
    id: "session:one",
    title: "SessionOne",
    projectId: project.id,
    workerSessionId: worker.id,
    agentId: agent.agentId,
    sessionKind: "worker",
    status: "complete"
  });
  store.createLogicalSessionRoute({
    logicalSessionId: worker.id,
    legacySessionId: session.id,
    providerThreadId: "thread:one",
    providerSessionId: "provider:one",
    providerId: "codex-app-server",
    boundCwd: directory,
    sessionName: "SessionOne"
  });
  return { directory, store, worker };
}

function createSchedule({store, worker}, overrides = {}) {
  return store.createScheduledSessionTask({
    automationId: overrides.automationId ?? "scheduled:one",
    logicalSessionId: overrides.logicalSessionId ?? worker.id,
    message: { type: "text", text: "Wake" },
    scheduleType: "once",
    runAt: "2026-09-06T00:00:00.000Z",
    nextRunAt: "2026-09-06T00:00:00.000Z",
    expiresAt: "2026-09-07T00:00:00.000Z",
    intervalSeconds: null,
    timezone: "UTC",
    missedPolicy: "coalesce_once",
    sourceType: "session",
    sourceId: overrides.logicalSessionId ?? worker.id,
    environment: "development",
    ...overrides
  });
}

test("Chat wake indicator needs no worker Session and publishes cancellation to the Session", async () => {
  const f = await fixture();
  try {
    const options = { environment: "development", now: "2026-09-05T00:00:00.000Z" };
    for (const kind of ["assistantChat", "projectChat"]) {
      const id = `session:${kind}`;
      const logicalSessionId = `logical:${kind}`;
      f.store.createSession({ id, title: kind, sessionKind: kind, status: "complete",
        projectId: kind === "projectChat" ? "work:one" : null, agentId: "agent:owner" });
      f.store.createLogicalSessionRoute({ logicalSessionId, legacySessionId: id,
        providerId: "test-provider", providerThreadId: id, providerSessionId: id,
        boundCwd: f.directory, sessionName: kind });
      const revision = f.store.stateRevision();
      createSchedule(f, { automationId: `schedule:${kind}`, logicalSessionId });
      assert.ok(f.store.listSessionIdsWithPendingScheduledWake(options).includes(id));
      assert.deepEqual(f.store.listWorkerSessionIdsWithPendingScheduledWake(options), []);
      assert.deepEqual(f.store.stateChangesAfter(revision).map(c => [c.entityType, c.entityId]), [["session", id]]);
      assert.equal(f.store.listSessionIdsWithPendingScheduledWake({ ...options, environment: "production" }).includes(id), false);
      f.store.updateScheduledSessionTask(`schedule:${kind}`, { status: "cancelled", nextRunAt: null });
      assert.equal(f.store.listSessionIdsWithPendingScheduledWake(options).includes(id), false);
      for (const status of ["completed", "error", "expired"]) {
        createSchedule(f, { automationId: `schedule:${kind}:${status}`, logicalSessionId, status });
        f.store.updateScheduledSessionTask(`schedule:${kind}:${status}`, { status });
      }
      createSchedule(f, { automationId: `schedule:${kind}:past-expiry`, logicalSessionId, expiresAt: options.now });
      createSchedule(f, { automationId: `schedule:${kind}:consumed`, logicalSessionId, nextRunAt: null });
      assert.equal(f.store.listSessionIdsWithPendingScheduledWake(options).includes(id), false);
    }
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Worker Session scheduled-wake projection only exposes active unexpired pending plans", async () => {
  const f = await fixture();
  try {
    const now = "2026-09-05T00:00:00.000Z";
    const revision = f.store.stateRevision();
    createSchedule(f);

    assert.deepEqual(f.store.listWorkerSessionIdsWithPendingScheduledWake({
      environment: "development", now
    }), [f.worker.id]);
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession(null, { environment: "development", now }), false);
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession("session:one", { environment: "development", now }), false);
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession(f.worker.id, {
      environment: "development", now
    }), true);
    assert.equal(presentWorkerSessionAcceptance(f.store.getWorkerSession(f.worker.id), {
      hasPendingScheduledWake: true
    }).hasPendingScheduledWake, true);
    assert.deepEqual(
      f.store.stateChangesAfter(revision).map((change) => [change.entityType, change.entityId]),
      [["session", "session:one"], ["workerSession", f.worker.id]]
    );

    f.store.updateScheduledSessionTask("scheduled:one", {
      status: "cancelled",
      nextRunAt: null
    });
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession(f.worker.id, {
      environment: "development", now
    }), false);

    createSchedule(f, {
      automationId: "scheduled:completed",
      nextRunAt: null
    });
    createSchedule(f, {
      automationId: "scheduled:expired",
      nextRunAt: "2026-09-04T00:00:00.000Z",
      expiresAt: "2026-09-04T12:00:00.000Z"
    });
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession(f.worker.id, {
      environment: "development", now
    }), false);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("one remaining pending plan keeps the worker Session indicator visible", async () => {
  const f = await fixture();
  try {
    const options = { environment: "development", now: "2026-09-05T00:00:00.000Z" };
    createSchedule(f, { automationId: "scheduled:first" });
    createSchedule(f, {
      automationId: "scheduled:second",
      scheduleType: "interval", intervalSeconds: 3600, expiresAt: null,
      nextRunAt: "2026-09-06T01:00:00.000Z"
    });
    f.store.updateScheduledSessionTask("scheduled:first", {
      status: "error",
      nextRunAt: null
    });
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession(f.worker.id, options), true);
    assert.deepEqual(f.store.listSessionIdsWithPendingScheduledWake(options), ["session:one"]);
    f.store.updateScheduledSessionTask("scheduled:second", {
      status: "completed",
      nextRunAt: null
    });
    assert.equal(f.store.hasPendingScheduledWakeForWorkerSession(f.worker.id, options), false);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
