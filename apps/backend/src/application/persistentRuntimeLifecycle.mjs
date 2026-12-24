import { suspendBackendLogging } from "../utils/backendLogging.mjs";

// Data-root migration lifecycle. The caller owns service construction; stop and
// reopen ordering is defined here, with maintenance drained before closing reads.
export function createPersistentRuntimeLifecycle({
  dshLivePublisher, taskSessionProjection, codexChoiceProjection,
  turnObservability, runtimeActivity, stateSyncPublisher, scheduledSessionTaskService,
  getResetForecastMonitor, openClackyManager, feishuGateway, codexRuntime,
  claudeManager, closeTimelineReadPool, domainStore, activateStoredBackendLogging, pauseDomainEffects, resumeDomainEffects, waitForFollowups,
  chatResourceService,memoryExtractionScheduler,memoryTopicService
}) {
function withRuntimeBlockers(blockers) {
  if (dshLivePublisher.activeTurnCount > 0) blockers.push({ kind: "live_provider_turns", count: dshLivePublisher.activeTurnCount });
  if (taskSessionProjection.pendingMemoryCount > 0) blockers.push({ kind: "background_memory_tasks", count: taskSessionProjection.pendingMemoryCount });
  if (codexChoiceProjection.pendingCount > 0) blockers.push({ kind: "background_choice_tasks", count: codexChoiceProjection.pendingCount });
  return blockers;
}

async function inspectDataRootMigrationBlockers() {
  return withRuntimeBlockers(await domainStore.readDataRootMigrationBlockers());
}

async function inspectBackendUpgradeBlockers(includeDetails) {
  return withRuntimeBlockers(await domainStore.readBackendUpgradeBlockers(includeDetails));
}

async function quiescePersistentRuntime() {
  await Promise.all([runtimeActivity.stopTimers(), scheduledSessionTaskService.stop(), pauseDomainEffects?.()]);
  await runtimeActivity.waitForMaintenance();
  await turnObservability.flush();
  stateSyncPublisher.cancelPendingPublish();
  runtimeActivity.closeTimelinePublisher();
  await getResetForecastMonitor()?.stop();
  await openClackyManager.stop();
  const stopped = await Promise.allSettled([
    feishuGateway.close(),
    codexRuntime.close(),
    claudeManager.close()
  ]);
  const failure = stopped.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  await waitForFollowups?.();
  await Promise.all([chatResourceService?.pause(),memoryExtractionScheduler?.pause(),memoryTopicService?.pause()]);
  await closeTimelineReadPool();
  await turnObservability.close();
  await domainStore?.suspend();
  await suspendBackendLogging();
}

async function resumePersistentRuntime() {
  await domainStore?.initialize();
  await turnObservability?.initialize();
  await resumeDomainEffects?.();
  activateStoredBackendLogging();
  runtimeActivity.startTimelinePublisher();
  scheduledSessionTaskService.start();
  getResetForecastMonitor()?.start();
  openClackyManager.start();
  await chatResourceService?.resume();await memoryTopicService?.resume();await memoryExtractionScheduler?.resume();
  runtimeActivity.startQueueTimer();
  runtimeActivity.trackMaintenance(feishuGateway.initialize().catch((error) => {
    console.warn(`[feishu] gateway resume failed error=${error?.message ?? error}`);
  }));
}

  return { inspectDataRootMigrationBlockers, inspectBackendUpgradeBlockers, quiescePersistentRuntime, resumePersistentRuntime };
}
