import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "./corptieStore.mjs";
import { reconcileStartupExecution } from "./startupExecutionRepair.mjs";
import { createStartupCoordinationRecovery } from "../application/startupCoordinationRecovery.mjs";

if (isMainThread || !parentPort || !workerData?.dbPath) {
  throw Object.assign(new Error("Startup recovery requires a dedicated database Worker."), { code: "DATABASE_WORKER_REQUIRED" });
}

// A "start" line without the matching completion line is proof that the
// process was killed mid-recovery rather than merely being slow.
console.info("[startup-execution-recovery]", JSON.stringify({
  phase: "start", pid: process.pid, at: new Date().toISOString()
}));

const store = new CorptieStore({
  dbPath: workerData.dbPath, configPath: workerData.configPath,
  dataRoot: workerData.dataRoot, manageProcessEnvironment: false
});

try {
  await store.initialize({ resolveDataPath: false, performMigrations: false, initializeRuntimeIndexes: false });
  const result = reconcileStartupExecution(store, createStartupCoordinationRecovery(store));
  // A completion receipt is sent only after COMMIT and closing the sole
  // recovery connection. The main thread then registers the exact queue IDs.
  await store.close({ checkpoint: false });
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch { /* Keep the recovery error. */ }
  parentPort.postMessage({ ok: false, error: {
    name: error?.name ?? "Error", code: error?.code ?? "STARTUP_RECOVERY_FAILED",
    message: error?.message ?? String(error), stack: error?.stack
  } });
}
