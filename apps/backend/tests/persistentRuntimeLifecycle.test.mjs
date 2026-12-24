import test from "node:test";
import assert from "node:assert/strict";
import { createPersistentRuntimeLifecycle } from "../src/application/persistentRuntimeLifecycle.mjs";

test("migration blockers include durable work and transient background activity", async () => {
  const durable = [{ kind: "active_session_turns", count: 2 }, { kind: "scheduled_tasks", count: 3 }, { kind: "artifact_writes", count: 1 }];
  const lifecycle = createPersistentRuntimeLifecycle({
    domainStore: { readDataRootMigrationBlockers: async () => durable },
    dshLivePublisher: { activeTurnCount: 1 },
    taskSessionProjection: { pendingMemoryCount: 0 },
    codexChoiceProjection: { pendingCount: 4 }
  });
  assert.deepEqual(await lifecycle.inspectDataRootMigrationBlockers(), [
    { kind: "active_session_turns", count: 2 },
    { kind: "scheduled_tasks", count: 3 },
    { kind: "artifact_writes", count: 1 },
    { kind: "live_provider_turns", count: 1 },
    { kind: "background_choice_tasks", count: 4 }
  ]);
});

test("backend upgrades use a fresh upgrade query and retain runtime activity", async () => {
  const lifecycle = createPersistentRuntimeLifecycle({
    domainStore: { readBackendUpgradeBlockers: async details => {
      assert.equal(details, true);
      return [];
    } },
    dshLivePublisher: { activeTurnCount: 1 }, taskSessionProjection: { pendingMemoryCount: 1 },
    codexChoiceProjection: { pendingCount: 0 }
  });
  assert.deepEqual(await lifecycle.inspectBackendUpgradeBlockers(true), [
    { kind: "live_provider_turns", count: 1 }, { kind: "background_memory_tasks", count: 1 }
  ]);
});

test("resume reads the current monitor and restarts services in the original order", async () => {
  const calls = [];
  let monitor = null;
  const lifecycle = createPersistentRuntimeLifecycle({
    domainStore: { initialize: async () => calls.push("database") },
    activateStoredBackendLogging: () => calls.push("logging"),
    runtimeActivity: {
      startTimelinePublisher: () => calls.push("timeline"),
      startQueueTimer: () => calls.push("queue"),
      trackMaintenance: promise => { calls.push("maintenance"); return promise; }
    },
    scheduledSessionTaskService: { start: () => calls.push("scheduled") },
    getResetForecastMonitor: () => monitor,
    openClackyManager: { start: () => calls.push("provider") },
    feishuGateway: { initialize: async () => calls.push("gateway") }
  });
  monitor = { start: () => calls.push("monitor") };
  await lifecycle.resumePersistentRuntime();
  assert.deepEqual(calls, [
    "database", "logging", "timeline", "scheduled", "monitor", "provider", "queue", "gateway", "maintenance"
  ]);
});

test("migration before first snapshot can flush an unopened observation queue", async () => {
  const { ObservationWorkerPort } = await import("../src/observability/observationWorkerPort.mjs");
  const port = new ObservationWorkerPort(() => assert.fail("flush must not create a worker"));
  await port.flush();
  await assert.rejects(port.summary(), {code:"OBSERVATION_STORE_UNAVAILABLE"});
  await port.close();
});
