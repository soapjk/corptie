import { isUserConversation } from "./conversationMessage.mjs";

export function reconcileStartupQueue(store, coordinationTurns, registerQueuedWork) {
  // A durable user message which has never been attempted still belongs to
  // its original queue. An attempted or ambiguous send is never replayed here.
  const queued = new Map();
  const counts = store.runInTransaction(() => {
    coordinationTurns.recover((sessionId, operationId) => queued.set(operationId, sessionId));
    const deliveries = [];
    const unsent = store.selectAll(`SELECT op.task_id, op.session_id, d.delivery_id,
        json_extract(op.source_json,'$.type') AS source_type
      FROM message_deliveries d JOIN agent_operations op ON op.task_id=d.message_id AND op.session_id=d.session_id
      JOIN sessions s ON s.id=op.session_id AND s.deleted_at IS NULL AND s.archived=0
      WHERE d.status='queued' AND d.attempt_count=0 AND d.last_attempt_at IS NULL
        AND d.provider_acknowledged_at IS NULL AND d.provider_turn_id IS NULL
        AND op.kind='user' AND op.status='queued' AND op.started_at IS NULL AND op.target_turn_id IS NULL
        AND json_extract(op.source_json,'$.mailboxMessageId') IS NULL
        AND json_extract(op.source_json,'$.automationId') IS NULL AND json_extract(op.source_json,'$.scheduledTaskId') IS NULL
        AND json_extract(op.source_json,'$.deliveryId')=d.delivery_id`);
    for (const row of unsent) {
      if (!isUserConversation({ kind: "user", source: { type: row.source_type } })) continue;
      queued.set(row.task_id, row.session_id);
      deliveries.push(row.delivery_id);
    }
    return store.reconcileInterruptedSessionExecutionAtStartup(undefined, [...queued.keys()], deliveries);
  });
  for (const [operationId, sessionId] of queued) registerQueuedWork(sessionId, operationId);
  return counts;
}

export function scheduleBackendStartupMaintenance({
  store, coordinationTurns, registerQueuedWork, taskDeletionService, trackStartupMaintenance, runProviderStartupMaintenance,
  knownActiveWorktrees, worktreeIntegrationJobService, reconcileEntityTasksAtStartup,
  reconcileWorkChatsAtStartup, scheduledSessionTaskService, runtimeActivity,
  tickAgentWorkQueue, emitEvent, artifactService, feishuGateway,
  skillRegistryService, legacySessionHistoryRepairService, childTaskDeliveryService, taskCoordinationService
}) {
  // Store-backed APIs and state streams are the Backend readiness boundary.
  // Provider runtimes, recovery, and route verification are optional
  // capabilities: start them only after the frontend can connect, and contain
  // every failure inside the affected background capability.
  setImmediate(() => {
    const reconciled = reconcileStartupQueue(store, coordinationTurns, registerQueuedWork);
    if (Object.values(reconciled).some((count) => count > 0)) {
      console.warn(`[startup-interruption-reconcile] ${JSON.stringify(reconciled)}`);
    }
    const recoveredTaskDeletions = taskDeletionService.recoverInterruptedDeletions();
    taskCoordinationService?.recover();
    if (recoveredTaskDeletions > 0) {
      console.warn(`[task-deletion-recovery] ${JSON.stringify({ recoveredTaskDeletions })}`);
    }
    trackStartupMaintenance(runProviderStartupMaintenance([...knownActiveWorktrees.values()]));
    reconcileEntityTasksAtStartup();
    trackStartupMaintenance(reconcileWorkChatsAtStartup());
    scheduledSessionTaskService.start();
    runtimeActivity.startQueueTimer();
    tickAgentWorkQueue().catch((error) => emitEvent("AgentWorkQueueError", { error: error.message }));
  });
  setImmediate(() => {
    trackStartupMaintenance(Promise.all([artifactService.runStartupMaintenance(),worktreeIntegrationJobService.recover()])
      .then(async ([recoveredArtifactContentOperations]) => {
        if (recoveredArtifactContentOperations.length > 0) {
          console.warn(`[artifact-recovery] ${JSON.stringify(recoveredArtifactContentOperations)}`);
        }
        await childTaskDeliveryService?.recover();
      })
      .catch((error) => {
        console.warn(`[artifact-recovery] startup maintenance failed code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
      }));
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
