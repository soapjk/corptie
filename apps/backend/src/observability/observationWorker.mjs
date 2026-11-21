import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "../store/corptieStore.mjs";
import { serializeStoreDomainError } from "../store/storeDomainErrorWire.mjs";
import { validateStoreDomainArguments } from "../store/storeDomainContract.mjs";
import { CodeTaskObservabilityService } from "./codeTaskObservability.mjs";
import { OBSERVABILITY_DEPENDENCY_PINS } from "./dependencyContractManifest.mjs";
import { observationOperations } from "./observationOperations.mjs";

if (isMainThread || !parentPort) throw new Error("Observation persistence requires its own Worker.");
const store = new CorptieStore({ dbPath: workerData.dbPath, configPath: workerData.configPath,
  dataRoot: workerData.dataRoot, manageProcessEnvironment: false });
try {
  await store.initialize({ resolveDataPath: false, performMigrations: false, initializeRuntimeIndexes: false });
  const service = new CodeTaskObservabilityService({
    store, environment: workerData.environment, dataRootResolver: () => workerData.observationRoot,
    resolveArtifactPin(id, version) {
      if (!OBSERVABILITY_DEPENDENCY_PINS.some(pin => pin.artifactId === id && pin.version === version)) return null;
      const stored = store.getArtifactVersion(id, version);
      return stored && { ...stored, acceptanceState: stored.approvalStatus === "approved" ? "approved_fixed" : "unapproved" };
    }
  });
  const configuration = service.initialize();
  parentPort.on("message", message => {
    if (message?.type !== "execute") return;
    let committed = false;
    try {
      if (!Object.hasOwn(observationOperations, message.method)) throw new Error("Unknown observation operation.");
      validateStoreDomainArguments(message.args);
      const value = message.method === "configuration" ? configuration : service[message.method](...message.args);
      if (message.method === "ingestProviderEvent") service.flush();
      committed = observationOperations[message.method] === "write";
      const payload = new TextEncoder().encode(JSON.stringify({ value }));
      if (payload.byteLength > workerData.maximumResultBytes) throw Object.assign(new Error("Observation result too large."), { code: "STORE_RESULT_TOO_LARGE" });
      parentPort.postMessage({ type: "result", requestId: message.requestId, committed, payload }, [payload.buffer]);
    } catch (error) {
      parentPort.postMessage({ type: "result", requestId: message.requestId, committed, error: serializeStoreDomainError(error, committed) });
    }
  });
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  parentPort.postMessage({ type: "fatal", error: serializeStoreDomainError(error) });
  parentPort.close();
}
