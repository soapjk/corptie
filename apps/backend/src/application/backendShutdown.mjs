import { closeCodexStateWorkers } from "../runtime/codexStateWorkerRunner.mjs";
import { closeDataRootDatabaseWorkers } from "../runtime/dataRootDatabasePort.mjs";

export function createBackendShutdown({
  backgroundAgentService, memoryExtractionScheduler, memoryTopicService, getClientDeviceGateway, taskSummaryService,
  turnObservability, runtimeActivity, mcpCleanupInterval, turnExecutionProbe, mcpRegistryService,
  stateSyncPublisher, scheduledSessionTaskService, getResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime, skillMcpGateway,
  runIsolationCoordinator, projectCodeFreshnessMonitor, closeProjectDatabaseWorkers,
  closeTimelineReadPool, store, domainStore, dataRootMigrationCoordinator,
  backendDataRootOwnership
}) {
  let shutdownPromise = null;
  return function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      memoryTopicService?.close();
      backgroundAgentService.close();
      turnExecutionProbe?.close();
      await memoryExtractionScheduler?.close();
      await getClientDeviceGateway()?.close();
      taskSummaryService.close();
      turnObservability.flush();
      runtimeActivity.stopTimers();
      clearInterval(mcpCleanupInterval);
      mcpRegistryService?.credentialMigration?.cancel();
      await mcpRegistryService?.secretStore?.pause?.();
      stateSyncPublisher.cancelPendingPublish();
      runtimeActivity.closeTimelinePublisher();
      scheduledSessionTaskService.stop();
      await getResetForecastMonitor()?.stop();
      openClackyManager.stop();
      await feishuGateway.close();
      await codexRuntime.close();
      await skillMcpGateway.close();
      await runIsolationCoordinator?.close();
      projectCodeFreshnessMonitor.close();
      await closeProjectDatabaseWorkers?.();
      await Promise.all([closeCodexStateWorkers({ graceMs: 1000 }), closeDataRootDatabaseWorkers()]);
      await closeTimelineReadPool();
      turnObservability.flush();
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
