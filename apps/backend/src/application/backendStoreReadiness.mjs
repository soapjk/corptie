import { migrateRepositoryGitState, repositoryPrivateRoot } from "../runtime/repositoryPrivateState.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import { StateSyncService } from "./stateSyncService.mjs";
import { CodexResetForecastMonitor } from "../runtime/codexResetForecastMonitor.mjs";

export async function initializeBackendStoreReadiness({
  store, databaseStore, benchmarkControlPlane, runIsolationCoordinator, runIsolationDataRoot,
  developmentPreview, dataRootMigrationCoordinator, turnObservability,
  artifactService, cleanupArtifactCommitHook, chatResourceService,
  collaborationCore, readControlPlaneSnapshotEnvelope, readControlPlaneChanges, stateRevision,
  runtimeActivity, scheduleStateSyncPublish, scheduleTimelineChangePublish,
  activateStoredBackendLogging, onStateSyncReady,
  onResetForecastMonitorReady
}) {
  benchmarkControlPlane.initialize();
  if (runIsolationCoordinator) {
    await mkdir(runIsolationDataRoot, { recursive: true, mode: 0o700 });
    await runIsolationCoordinator.initialize();
    console.log(`[run-isolation] production coordinator ready dataRootHash=${runIsolationCoordinator.service.binding.canonicalPathHash}`);
  }
  if (!developmentPreview) await dataRootMigrationCoordinator.initialize();
  const telemetryConfiguration = await turnObservability.initialize();
  console.log(`[turn-observability] ${JSON.stringify(telemetryConfiguration)}`);
  // Only establish local Artifact directories before readiness. Traversal,
  // orphan audits, FTS rebuilds and usage reconciliation are maintenance.
  await artifactService.initialize({ performMaintenance: false });
  // Development Preview is diagnostic-only: it must never race production to
  // rewrite repository-local Git configuration. Production retires old installations once per
  // repository common directory rather than once per linked Worktree.
  if (!developmentPreview) void databaseStore.listGitRepositories().then(repositories => Promise.allSettled(repositories.map((repository) => {
    return (async () => {
      try {
        await cleanupArtifactCommitHook(repository.path);
        const run = promisify(execFile);
        const output = (cwd, args) => run("git", ["-C",cwd,...args], {encoding:"utf8",timeout:10000}).then(result=>result.stdout);
        await migrateRepositoryGitState(await repositoryPrivateRoot(repository.path,output),output);
      }
      catch (error) {
        console.error(`[artifact-commit-gate] cleanup failed repository=${repository.id} path=${repository.path} code=${error.code ?? "ERROR"} message=${error.message}`);
      }
    })();
  }))).catch(error => console.error("[artifact-commit-gate] repository inventory failed", error));
  await chatResourceService.initialize();
  const collaborationMigration = await collaborationCore.initialize();
  if (collaborationMigration.status === "applied") {
    console.log(`[collaboration-migration] id=${collaborationMigration.migrationId} migratedTasks=${collaborationMigration.migratedTaskCount}`);
  }
  const stateSyncService = new StateSyncService({
    snapshot: readControlPlaneSnapshotEnvelope, changes: readControlPlaneChanges, revision: stateRevision
  });
  onStateSyncReady(stateSyncService);
  runtimeActivity.startTimelinePublisher();
  store.setStateDirtyListener(scheduleStateSyncPublish);
  store.setTimelineDirtyListener(scheduleTimelineChangePublish);
  const codexResetProxy = store.settings().agentProxy?.codex;
  const codexResetForecastMonitor = await CodexResetForecastMonitor.load({
    store: databaseStore,
    proxyUrl: codexResetProxy?.enabled
      ? codexResetProxy.httpsProxy || codexResetProxy.httpProxy || codexResetProxy.allProxy
      : null
  });
  onResetForecastMonitorReady(codexResetForecastMonitor);
  const detachedOrphanedAgents = await collaborationCore.detachMissingSessionBindings();
  if (detachedOrphanedAgents.length > 0) {
    console.log(`[collaboration] detached deleted Session bindings from ${detachedOrphanedAgents.length} Agent(s)`);
  }
  activateStoredBackendLogging();
  console.log(`[store] SQLite ready at ${store.dbPath}`);
}
