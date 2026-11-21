import { BenchmarkCatalog } from "../benchmark/catalog.mjs";
import { BenchmarkOrchestrator } from "../benchmark/orchestrator.mjs";
import { ReleaseGate } from "../benchmark/releaseGate.mjs";
import { TelemetryCorrelator } from "../benchmark/telemetryCorrelator.mjs";
import { DEPENDENCY_CONTRACT_MANIFEST, DEPENDENCY_MANIFEST_IDENTITY } from "../benchmark/contracts.mjs";
import { benchmarkError } from "../benchmark/canonical.mjs";
import { createArtifactEvidencePort } from "../benchmark/ports.mjs";
import { createBenchmarkProductionPorts } from "../benchmark/productionPorts.mjs";
import { ProviderNeutralCodeTaskExecutionService } from "./providerNeutralCodeTaskExecutionService.mjs";

export function createBenchmarkControlPlaneComposition({
  store, artifactService, sessionApplicationService, turnObservability,
  runIsolationCoordinator, projectToolsetProduction,
  projectCodeStartupReceipts, projectCodeApplicationService
}) {
  const artifactEvidencePort = createArtifactEvidencePort(artifactService);
  const codeTaskExecution = new ProviderNeutralCodeTaskExecutionService({
    sessionService: sessionApplicationService,
    store,
    observabilityService: turnObservability
  });
  const ports = runIsolationCoordinator && projectToolsetProduction
    ? createBenchmarkProductionPorts({
      store,
      artifactEvidencePort,
      startupReceipts: projectCodeStartupReceipts,
      projectCodeApplicationService,
      projectToolsetProduction,
      runIsolationCoordinator,
      observabilityService: turnObservability,
      codeTaskExecutionService: codeTaskExecution
    })
    : { artifactEvidencePort };
  const catalog = new BenchmarkCatalog();
  const orchestrator = new BenchmarkOrchestrator({
    ports, correlator:new TelemetryCorrelator(), releaseGate:new ReleaseGate(),
    controlStore: {
      createAttempt: (...args) => store.benchmarkRunCreateAttempt(...args),
      getExperiment: (...args) => store.benchmarkRunGetExperiment(...args),
      getGateDecision: (...args) => store.benchmarkRunGetGateDecision(...args),
      getReport: (...args) => store.benchmarkRunGetReport(...args),
      linkReceipts: (...args) => store.benchmarkRunLinkReceipts(...args),
      listRunReports: (...args) => store.benchmarkRunListRunReports(...args),
      saveGateDecision: (...args) => store.benchmarkRunSaveGateDecision(...args),
      saveReport: (...args) => store.benchmarkRunSaveReport(...args),
      transitionExperiment: (...args) => store.benchmarkRunTransitionExperiment(...args),
      updateAttemptControl: (...args) => store.benchmarkRunUpdateAttemptControl(...args),
    }
  });
  return {
    manifest: () => ({manifest:DEPENDENCY_CONTRACT_MANIFEST, manifestIdentity:DEPENDENCY_MANIFEST_IDENTITY}),
    catalogList: () => catalog.suite(),
    catalogGet(id) {
      const sample = catalog.get(id);
      if (!sample) throw benchmarkError("BENCHMARK_CATALOG_NOT_FOUND", "Catalog sample not found.", "catalog", {statusCode:404});
      return sample;
    },
    createExperiment: (...args) => store.benchmarkCreateExperiment(...args),
    getExperiment: (...args) => store.benchmarkGetExperiment(...args),
    listExperiments: (...args) => store.benchmarkListExperiments(...args),
    getReport: (...args) => store.benchmarkGetReport(...args),
    getDecision: (...args) => store.benchmarkGetDecision(...args),
    runExperiment: async (sessionId, id) => orchestrator.run(await store.benchmarkScope(sessionId), id),
    cancelExperiment: async (sessionId, id, version) => orchestrator.cancel(await store.benchmarkScope(sessionId), id, version)
  };
}
