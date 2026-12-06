import { Worker } from "node:worker_threads";

function runStoreWorker(options, operation, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./storeMigrationWorker.mjs", import.meta.url), {
      workerData: {
        dbPath: options.dbPath,
        configPath: options.configPath,
        dataRoot: options.dataRoot,
        operation
      }
    });
    let settled = false;
    worker.on("message", (message) => {
      if (message?.type === "migration-progress") {
        if (typeof onProgress === "function") onProgress(message);
        return;
      }
      settled = true;
      if (message?.ok) {
        // The Worker may keep working after the handshake (reclaiming the WAL,
        // verifying references). That work is best-effort and must never be the
        // reason a quitting backend takes minutes to exit.
        worker.unref();
        resolve(message);
        return;
      }
      const error = new Error(message?.error?.message ?? "Store migration worker failed.");
      error.name = message?.error?.name ?? "Error";
      if (message?.error?.code) error.code = message.error.code;
      if (message?.error?.stack) error.stack = message.error.stack;
      reject(error);
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled && code !== 0) reject(new Error(`Store migration worker exited with code ${code}.`));
      if (!settled) reject(new Error("Store migration worker exited without a completion result."));
    });
  });
}

export function migrateStoreOffMainThread(options, onProgress) {
  return runStoreWorker(options, "migrate", onProgress);
}

export function optimizeStoreOffMainThread(options) {
  return runStoreWorker(options, "optimize");
}

// Duplicate coordination-summary cleanup is idempotent, bounded data repair.
// It must never sit on the awaited startup path: on a large, slow database its
// per-report lookups can take seconds and starve the domain worker's ready
// handshake. Run it in its own Worker after startup instead.
export function repairCoordinationSummariesOffMainThread(options) {
  return runStoreWorker(options, "repair");
}

export function backfillHistoryOffMainThread(options, onProgress) {
  return runStoreWorker(options, "history", onProgress);
}
