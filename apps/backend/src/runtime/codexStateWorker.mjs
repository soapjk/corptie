import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { readRolloutPath, readCapacityRetry, repairRelocatedRollouts, repairMigratedRollouts } from "./codexStateWorkerOperations.mjs";

if (isMainThread || !parentPort) throw new Error("Codex state maintenance requires its database Worker.");
try {
  const handlers = { readRolloutPath, readCapacityRetry, repairRelocatedRollouts, repairMigratedRollouts };
  if (!Object.hasOwn(handlers, workerData?.operation)) {
    throw Object.assign(new Error("Unsupported Codex state operation."), { code:"CODEX_STATE_OPERATION_INVALID", outcome:"not_submitted" });
  }
  const result = await handlers[workerData.operation](workerData);
  parentPort.postMessage({ok:true,result});
} catch (error) {
  parentPort.postMessage({ok:false,error:{
    name:error?.name ?? "Error", message:error?.message ?? String(error),
    code:error?.code ?? "CODEX_STATE_OPERATION_FAILED", outcome:error?.outcome ?? "unknown",
    ...(error?.backupPath ? {backupPath:error.backupPath} : {})
  }});
}
