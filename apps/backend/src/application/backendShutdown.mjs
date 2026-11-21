import { closeCodexStateWorkers } from "../runtime/codexStateWorkerRunner.mjs";
import { closeDataRootDatabaseWorkers } from "../runtime/dataRootDatabasePort.mjs";

export function createBackendShutdown({
  backgroundAgentService, memoryExtractionScheduler, memoryTopicService, chatResourceService, getClientDeviceGateway, taskSummaryService,
  turnObservability, runtimeActivity, mcpCleanupInterval, turnExecutionProbe, mcpRegistryService,
  stateSyncPublisher, scheduledSessionTaskService, getResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime, skillMcpGateway,
  runIsolationCoordinator, projectCodeFreshnessMonitor, closeProjectDatabaseWorkers, closeProviderIngress, closeDomainEffects,
  closeTimelineReadPool, store, domainStore, dataRootMigrationCoordinator,
  backendDataRootOwnership
}) {
  let shutdownPromise = null;
  return function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      backgroundAgentService.close();
      turnExecutionProbe?.close();
      await memoryExtractionScheduler?.close();
      await getClientDeviceGateway()?.close();
      taskSummaryService.close();
      await turnObservability.flush();
      runtimeActivity.stopTimers();
      clearInterval(mcpCleanupInterval);
      mcpRegistryService?.credentialMigration?.cancel();
      await mcpRegistryService?.secretStore?.pause?.();
      stateSyncPublisher.cancelPendingPublish();
      runtimeActivity.closeTimelinePublisher();
      scheduledSessionTaskService.stop();
      await getResetForecastMonitor()?.stop();
      await openClackyManager.stop();
      await feishuGateway.close();
      await codexRuntime.close();
      await closeProviderIngress?.();
      await chatResourceService?.close();
      await closeDomainEffects?.();
      await memoryTopicService?.close();
      await skillMcpGateway.close();
      await runIsolationCoordinator?.close();
      projectCodeFreshnessMonitor.close();
      await closeProjectDatabaseWorkers?.();
      await Promise.all([closeCodexStateWorkers({ graceMs: 1000 }), closeDataRootDatabaseWorkers()]);
      await closeTimelineReadPool();
      await turnObservability.close();
      await domainStore?.close();
      await store.close({
        checkpoint: dataRootMigrationCoordinator.status()?.restartRequired !== true
      });
      await backendDataRootOwnership.release();
      process.exit(0);
    })();
    return shutdownPromise;
  };
}
