import { Worker } from "../utils/backendLogging.mjs";

const pending = new Map();

// One named command, one Worker per database, no synchronous fallback or
// automatic writer retry. A lost receipt may mean COMMIT succeeded: keep
// admission closed and require a fresh host startup to reconcile durable state.
export function recoverStartupExecutionOffMainThread(options, {
  createWorker = workerData => new Worker(new URL("./startupExecutionRecoveryWorker.mjs", import.meta.url), {workerData}),
  timeoutMs = 120_000
} = {}) {
  if (pending.has(options.dbPath)) return pending.get(options.dbPath);
  if (!options.dbPath || options.dbPath === ":memory:") {
    return Promise.reject(Object.assign(new Error("Startup recovery requires a durable database path."), { code: "STARTUP_RECOVERY_PATH_REQUIRED" }));
  }
  let worker;
  let timer;
  const promise = new Promise((resolve, reject) => {
    worker = createWorker({
      dbPath: options.dbPath, configPath: options.configPath, dataRoot: options.dataRoot
    });
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    timer = setTimeout(() => {
      // Never terminate a writer at an unknown commit boundary or spawn a
      // replacement. Health remains responsive while readiness stays false.
      finish(Object.assign(new Error("Startup recovery exceeded its deadline; commit outcome is unknown."), {
        code: "STARTUP_RECOVERY_OUTCOME_UNKNOWN"
      }));
    }, timeoutMs);
    timer.unref();
    worker.once("message", message => {
      if (pending.get(options.dbPath) === promise) pending.delete(options.dbPath);
      if (message?.ok && message.result?.counts && Array.isArray(message.result?.queued)) {
        finish(null, message.result);
      } else {
        finish(Object.assign(new Error(message?.error?.message ?? "Startup recovery returned no valid completion receipt."), {
          name: message?.error?.name ?? "Error",
          code: message?.error?.code ?? "STARTUP_RECOVERY_OUTCOME_UNKNOWN",
          ...(message?.error?.stack ? { stack: message.error.stack } : {})
        }));
      }
    });
    worker.once("error", error => finish(Object.assign(error, { code: "STARTUP_RECOVERY_OUTCOME_UNKNOWN" })));
    worker.once("exit", code => {
      finish(Object.assign(new Error(`Startup recovery Worker exited without a completion receipt (code ${code}).`), {
        code: "STARTUP_RECOVERY_OUTCOME_UNKNOWN"
      }));
      if (pending.get(options.dbPath) === promise) pending.delete(options.dbPath);
    });
  });
  if (worker) pending.set(options.dbPath, promise);
  return promise;
}
