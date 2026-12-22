import { recoverStartupExecutionOffMainThread } from "../store/startupExecutionRecoveryRunner.mjs";

// Startup maintenance is real work: provider preflights, cleanup scans and
// detached SQLite repair. None of it may compete with the first successful
// /state/snapshot, otherwise the App waits on a 10s Store queue deadline
// while health already says the backend is ready. Hold every maintenance
// callback until the first screen can actually render, then release once.
export function createFirstScreenMaintenanceGate({ onRelease = () => {} } = {}) {
  let released = false;
  const pending = [];
  const serialPending = [];
  let serialTail = Promise.resolve();
  const report = error => console.error("[first-screen-maintenance] task failed", error);
  const start = task => { void Promise.resolve().then(task).catch(report); };
  const runSerial = task => {
    if (!released) {
      serialPending.push(task);
      return;
    }
    // Runtime-event follow-ups are durable but not latency-critical. Draining
    // them one at a time (with a loop turn between) keeps a replayed outbox
    // from turning into a burst of 8-second SQLite commands on the single-slot
    // write Worker after the first screen has rendered.
    serialTail = serialTail
      .catch(() => {})
      .then(() => new Promise(resolve => setImmediate(resolve)))
      .then(task)
      .catch(report);
    return serialTail;
  };
  return {
    run(task) {
      if (released) start(task);
      else pending.push(task);
    },
    runSerial,
    release() {
      if (released) return false;
      released = true;
      const tasks = pending.splice(0);
      const deferred = serialPending.splice(0);
      for (const task of tasks) start(task);
      for (const task of deferred) runSerial(task);
      onRelease(tasks.length + deferred.length);
      return true;
    },
    get isReleased() { return released; }
  };
}

export async function reconcileStartupQueue(location, registerQueuedWork, onCommitted = () => {}) {
  const startedAt = Date.now();
  const { counts, queued } = await recoverStartupExecutionOffMainThread({
    dbPath: location.dbPath, configPath: location.configPath, dataRoot: location.dataRoot
  });
  for (const [operationId, sessionId] of queued) registerQueuedWork(sessionId, operationId);
  onCommitted();
  // Paired with the Worker's start/finish lines: a start with no matching
  // finish means the process was terminated mid-recovery, not slow.
  console.info("[startup-execution-recovery]", JSON.stringify({
    phase: "applied", queued: queued.length, counts, elapsedMs: Date.now() - startedAt
  }));
  return counts;
}

export function scheduleBackendStartupMaintenance({
  taskDeletionService, trackStartupMaintenance, runProviderStartupMaintenance,
  readMovedWorktrees, worktreeIntegrationJobService, reconcileEntityWorkerSessionsAtStartup,
  reconcileProjectChatsAtStartup, scheduledSessionTaskService, runtimeActivity,
  tickAgentWorkQueue, emitEvent, artifactService, feishuGateway,
  skillRegistryService, legacySessionHistoryRepairService, childTaskDeliveryService, taskCoordinationService
}) {
  // Store-backed APIs and state streams are the Backend readiness boundary.
  // Provider runtimes, recovery, and route verification are optional
  // capabilities: start them only after the frontend can connect, and contain
  // every failure inside the affected background capability.
  setImmediate(() => {
    trackStartupMaintenance(taskDeletionService.recoverInterruptedDeletions().then(recoveredWorkerSessionDeletions => {
      if (recoveredWorkerSessionDeletions > 0) console.warn(`[task-deletion-recovery] ${JSON.stringify({recoveredWorkerSessionDeletions})}`);
    }));
    if (taskCoordinationService) trackStartupMaintenance(taskCoordinationService.recover());
    trackStartupMaintenance(runProviderStartupMaintenance(readMovedWorktrees));
    trackStartupMaintenance(reconcileEntityWorkerSessionsAtStartup());
    trackStartupMaintenance(reconcileProjectChatsAtStartup());
    scheduledSessionTaskService.start();
    runtimeActivity.startQueueTimer();
    tickAgentWorkQueue().catch((error) => emitEvent("AgentWorkQueueError", { error: error.message }));
  });
  setImmediate(() => {
    trackStartupMaintenance((async () => {
      const run = async (name, recover) => {
        try { return await recover(); }
        catch (error) {
          console.warn(`[${name}-recovery] startup maintenance failed code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
        }
      };
      await Promise.all([
        run("artifact", async () => {
          const recovered = await artifactService.runStartupMaintenance();
          if (recovered.length) console.warn(`[artifact-recovery] ${JSON.stringify(recovered)}`);
        }),
        run("git", () => worktreeIntegrationJobService.recover())
      ]);
      await run("child-delivery", () => childTaskDeliveryService?.recover());
    })());
  });
  // Provider callbacks converge truth into SQLite before wake publication.
  // There is intentionally no periodic read/repair loop here.
  // Feishu reconciliation may stop daemons and call remote identity/model
  // services for every configured bot. It is maintenance, not an API
  // readiness dependency, so never hold the loopback server closed for it.
  setImmediate(() => {
    trackStartupMaintenance(feishuGateway.initialize()
      .then(() => {
        const status = feishuGateway.status();
        console.log(`[feishu] gateway ready cli=${status.cliAvailable ? status.cliPath : "unavailable"}`);
      })
      .catch((error) => {
        console.warn(`[feishu] gateway initialization failed error=${error?.message ?? error}`);
      }));
  });
  // Legacy Skill repair is maintenance, not a readiness dependency. Run it
  // only after the API is healthy so an invalid external package cannot block
  // every App launch. Persistent failure fingerprints suppress unchanged,
  // deterministic failures on later starts.
  setImmediate(() => {
    trackStartupMaintenance(skillRegistryService.repairLegacyRegistrations()
      .then((result) => {
        if (result.repaired.length > 0) {
          console.log(`[skills] repaired ${result.repaired.length} legacy Skill registration(s)`);
        }
        for (const skipped of result.skipped) {
          console.warn(`[skills] legacy Skill repair skipped skill=${skipped.skillId} reason=${skipped.reason}`);
        }
      })
      .catch((error) => {
        console.warn(`[skills] legacy Skill repair failed error=${error?.message ?? error}`);
      }));
  });
  // The 2026-08-26 Store-authority cutover deliberately removed Provider
  // history reads from GET. Repair pre-cutover Sessions once, after readiness,
  // and retain an audit row for every import, empty history, limitation or
  // failure. Timeline revisions wake connected clients after each commit.
  setImmediate(() => {
    trackStartupMaintenance(legacySessionHistoryRepairService.run()
      .then((result) => {
        console.log(`[legacy-history-repair] ${JSON.stringify({
          scanned: result.scanned,
          imported: result.imported,
          importedItems: result.importedItems,
          noHistory: result.noHistory,
          skipped: result.skipped,
          unsupported: result.unsupported,
          unavailable: result.unavailable,
          failed: result.failed
        })}`);
      })
      .catch((error) => {
        console.warn(`[legacy-history-repair] run failed code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
      }));
  });
}
