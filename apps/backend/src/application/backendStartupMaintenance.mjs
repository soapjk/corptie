import { recoverStartupExecutionOffMainThread } from "../store/startupExecutionRecoveryRunner.mjs";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { logError } from "../utils/errorDiagnostics.mjs";
import { SerializedOperationQueue } from "./serializedOperationQueue.mjs";

// Recovery itself can publish events. Keep their follow-ups in order and
// yield between Store commands once the backend has finished recovery.
export function createRuntimeFollowups() {
  const queue = new SerializedOperationQueue();
  const ready = Promise.withResolvers();
  queue.run(() => ready.promise);
  return {
    start: ready.resolve,
    idle: () => queue.tail,
    run(task) {
      return queue.run(async () => {
        await yieldTurn();
        return task();
      });
    }
  };
}

// Independent maintenance jobs on the same SQLite file share a writer.
// A failed job must not prevent the remaining maintenance from starting.
export async function runStartupMaintenanceSeries(jobs) {
  for (const [name, run] of Object.entries(jobs)) {
    await yieldTurn();
    try { await run(); }
    catch (error) { logError(name, error, { stage: "post-ready" }); }
  }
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
  reconcileProjectChatsAtStartup, artifactService, feishuGateway,
  skillRegistryService, legacySessionHistoryRepairService, childTaskDeliveryService, taskCoordinationService
}) {
  // Track the deferred callbacks as well as their jobs so a pause cannot miss them.
  trackStartupMaintenance(yieldTurn().then(() => {
    trackStartupMaintenance(taskDeletionService.recoverInterruptedDeletions().then(recoveredWorkerSessionDeletions => {
      if (recoveredWorkerSessionDeletions > 0) console.warn(`[task-deletion-recovery] ${JSON.stringify({recoveredWorkerSessionDeletions})}`);
    }));
    if (taskCoordinationService) trackStartupMaintenance(taskCoordinationService.recover());
    trackStartupMaintenance(runProviderStartupMaintenance(readMovedWorktrees));
    trackStartupMaintenance(runStartupMaintenanceSeries({
      "entity.sessions": reconcileEntityWorkerSessionsAtStartup,
      "project.chats": reconcileProjectChatsAtStartup
    }));
  }));
  trackStartupMaintenance(yieldTurn().then(() => {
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
  }));
  // Provider callbacks converge truth into SQLite before wake publication.
  // There is intentionally no periodic read/repair loop here.
  // Feishu reconciliation may stop daemons and call remote identity/model
  // services for every configured bot. It is maintenance, not an API
  // readiness dependency, so never hold the loopback server closed for it.
  trackStartupMaintenance(yieldTurn().then(() => {
    trackStartupMaintenance(feishuGateway.initialize()
      .then(() => {
        const status = feishuGateway.status();
        console.log(`[feishu] gateway ready cli=${status.cliAvailable ? status.cliPath : "unavailable"}`);
      })
      .catch((error) => {
        console.warn(`[feishu] gateway initialization failed error=${error?.message ?? error}`);
      }));
  }));
  // Legacy Skill repair is maintenance, not a readiness dependency. Run it
  // only after the API is healthy so an invalid external package cannot block
  // every App launch. Persistent failure fingerprints suppress unchanged,
  // deterministic failures on later starts.
  trackStartupMaintenance(yieldTurn().then(() => {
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
  }));
  // The 2026-08-26 Store-authority cutover deliberately removed Provider
  // history reads from GET. Repair pre-cutover Sessions once, after readiness,
  // and retain an audit row for every import, empty history, limitation or
  // failure. Timeline revisions wake connected clients after each commit.
  trackStartupMaintenance(yieldTurn().then(() => {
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
  }));
}
