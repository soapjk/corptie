import { closeCodexStateWorkers } from "../runtime/codexStateWorkerRunner.mjs";
import { closeDataRootDatabaseWorkers, dataRootDatabaseOperation } from "../runtime/dataRootDatabasePort.mjs";

export function createBackendShutdown({
  backgroundAgentService, memoryExtractionScheduler, memoryTopicService, chatResourceService, getClientDeviceGateway, taskSummaryService,
  turnObservability, runtimeActivity, mcpCleanupInterval, turnExecutionProbe, mcpRegistryService,
  stateSyncPublisher, scheduledSessionTaskService, getResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime, skillMcpGateway,
  runIsolationCoordinator, projectCodeFreshnessMonitor, closeProjectDatabaseWorkers, stopConsumers, closeProviderIngress, closeDomainEffects,
  closeTimelineReadPool, domainStore, dataRootMigrationCoordinator,
  backendDataRootOwnership
}) {
  let shutdownPromise = null;
  return function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      backgroundAgentService.close();
      turnExecutionProbe?.close();
      await Promise.all([runtimeActivity.stopTimers(), scheduledSessionTaskService.stop(), stopConsumers?.()]);
      await runtimeActivity.waitForMaintenance();
      await memoryExtractionScheduler?.close();
      await getClientDeviceGateway()?.close();
      taskSummaryService.close();
      await turnObservability.flush();
      clearInterval(mcpCleanupInterval);
      mcpRegistryService?.credentialMigration?.cancel();
      await mcpRegistryService?.secretStore?.pause?.();
      stateSyncPublisher.cancelPendingPublish();
      runtimeActivity.closeTimelinePublisher();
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
      await closeCodexStateWorkers({ graceMs: 1000 });
      await closeTimelineReadPool();
      await turnObservability.close();
      await domainStore.close();
      try {
        if (!dataRootMigrationCoordinator.isMaintaining()) {
          await dataRootDatabaseOperation("checkpoint", { sourcePath: domainStore.dbPath });
        }
      } finally {
        await closeDataRootDatabaseWorkers();
      }
      await backendDataRootOwnership.release();
      process.exit(0);
    })();
    return shutdownPromise;
  };
}
