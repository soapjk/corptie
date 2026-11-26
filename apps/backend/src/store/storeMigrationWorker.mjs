import { repairDuplicateCoordinationSummaries } from "../application/coordinationSummaryRepair.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "./corptieStore.mjs";
import { pruneStoreWriteReceipts } from "./storeWriteReceipts.mjs";

const store = new CorptieStore({
  dbPath: workerData.dbPath,
  configPath: workerData.configPath,
  dataRoot: workerData.dataRoot,
  manageProcessEnvironment: false
});

try {
  if (workerData.operation === "optimize") {
    await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
    // The 0x10000 flag inspects every table that lacks recent usage history.
    // On a multi-gigabyte Store that becomes a full-database startup scan and
    // can hold SQLite's writer lock for tens of seconds. Explicit maintenance
    // may optimize only the tables SQLite already identified as useful.
    store.db.run("PRAGMA optimize");
    await store.close({ checkpoint: false });
  } else if (workerData.operation === "repair") {
    // Schema is already migrated by the awaited startup pass. Only bounded,
    // idempotent cleanup runs here, off the readiness path. Receipt pruning is a
    // large DELETE (hundreds of thousands of rows on a long-lived database) and
    // must never share the single-slot write Worker's event loop: doing so blocks
    // the startup's first write until the 10s execution deadline kills the
    // backend. This detached Worker owns both cleanups after readiness.
    await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
    try { pruneStoreWriteReceipts(store); }
    catch (error) { console.warn(`[store-receipts] pruning skipped: ${error?.message ?? error}`); }
    await repairDuplicateCoordinationSummaries(store);
    await store.close({ checkpoint: false });
  } else {
    // The migration owns schema setup for a managed data root. Report coarse
    // phase progress to the parent so the App can show a real progress bar
    // during the (rare) upgrade instead of a frozen-looking startup. Callbacks
    // cannot cross workerData, so progress travels as postMessage events.
    await store.initialize({
      initializeRuntimeIndexes: false,
      onMigrationProgress: progress => parentPort?.postMessage({ type: "migration-progress", ...progress })
    });
    await store.close();
  }
  parentPort?.postMessage({ ok: true });
} catch (error) {
  logError("store-worker.migrate", error, { stage: "migration" });
  try {
    await store.close({ checkpoint: false });
  } catch {
    // Preserve the migration failure as the primary error.
  }
  parentPort?.postMessage({
    ok: false,
    error: {
      name: error?.name ?? "Error",
      message: error?.message ?? String(error),
      code: error?.code ?? null,
      stack: error?.stack ?? null
    }
  });
}
