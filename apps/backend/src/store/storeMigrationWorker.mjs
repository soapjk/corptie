import { backfillStoreHistory } from "./migrations/historyBackfill.mjs";
import { repairDuplicateCoordinationSummaries } from "../application/coordinationSummaryRepair.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "./corptieStore.mjs";
import { NativeDatabase } from "./nativeDatabase.mjs";
import { configureStoreDatabase } from "./storeDatabaseConnection.mjs";
import { verifyProjectIdentityReferences } from "./migrations/projectIdentityMigration.mjs";
import { pruneSessionCleanupReceipts, pruneStoreWriteReceipts } from "./storeWriteReceipts.mjs";
import { withSchemaBackup } from "./migrations/schemaBackup.mjs";
import { EXPECTED_SCHEMA_VERSION, readSchemaVersion } from "./schemaVersion.mjs";

const store = new CorptieStore({
  dbPath: workerData.dbPath,
  configPath: workerData.configPath,
  dataRoot: workerData.dataRoot,
  manageProcessEnvironment: false
});

// Whether this pass will rewrite the project identity. The rewritten tables are
// the only ones that can lose references, and the Store-wide verification of
// that is expensive, so it is worth one cheap read to know if it is needed.
function identityUpgradePending(dbPath) {
  let database;
  try {
    // Opened read-write but pinned to query_only: a strictly read-only handle
    // cannot attach a WAL database whose -shm file does not exist yet, which is
    // exactly the state after a clean shutdown reclaims the WAL.
    database = new NativeDatabase(dbPath);
    configureStoreDatabase(database, { readOnly: true, readCacheSizeKiB: 1024, readMmapSizeBytes: 0 });
    return Boolean(database.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='works'"));
  } catch {
    // No database yet, or genuinely unreadable: the migration itself will
    // report the real problem.
    return false;
  } finally {
    try { database?.close(); } catch { /* already closed */ }
  }
}

let verifyReferences = false;
let result;

try {
  if (workerData.operation === "optimize") {
    await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
    // The 0x10000 flag inspects every table that lacks recent usage history.
    // On a multi-gigabyte Store that becomes a full-database startup scan and
    // can hold SQLite's writer lock for tens of seconds. Explicit maintenance
    // may optimize only the tables SQLite already identified as useful.
    store.db.run("PRAGMA optimize");
    await store.close({ checkpoint: false });
  } else if (workerData.operation === "history") {
    await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
    await backfillStoreHistory(store.db, { background: true });
    await store.close({ checkpoint: false });
  } else if (workerData.operation === "repair") {
    // Share the WAL writer with normal traffic by pruning in short transactions.
    await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
    try { await pruneStoreWriteReceipts(store); }
    catch (error) { console.warn(`[store-receipts] pruning skipped: ${error?.message ?? error}`); }
    try { await pruneSessionCleanupReceipts(store); }
    catch (error) { console.warn(`[session-cleanup] receipt pruning skipped: ${error?.message ?? error}`); }
    await repairDuplicateCoordinationSummaries(store);
    await store.close({ checkpoint: false });
  } else {
    let progressSeq = 0;
    const report = progress => parentPort?.postMessage({
      type: "migration-progress", ...progress, progressSeq: ++progressSeq
    });
    result = await withSchemaBackup(workerData, async () => {
      verifyReferences = identityUpgradePending(workerData.dbPath);
      await store.initialize({
        initializeRuntimeIndexes: false, deferHistoryBackfill: true, onMigrationProgress: report
      });
      const schemaVersion = readSchemaVersion(store.db);
      if (schemaVersion !== EXPECTED_SCHEMA_VERSION) throw new Error(`Unexpected migrated database v${schemaVersion}`);
      await store.close({ checkpoint: false });
      return { schemaVersion };
    }, report);
  }
  parentPort?.postMessage({ ok: true, ...result });
  if (workerData.operation === "migrate") {
    // The upgrade committed its whole result into the WAL (gigabytes of frames
    // on a large Store). Applying them back to the database file is real work,
    // and doing it before the ready handshake would add minutes to the wait the
    // installer already times. It runs after readiness instead, and a passive
    // checkpoint never blocks a reader that appears meanwhile.
    let database;
    try {
      database = new NativeDatabase(workerData.dbPath);
      configureStoreDatabase(database);
      const startedAt = Date.now();
      // Passive, not truncate: this may run while the Store is opening its own
      // connection, and a passive checkpoint copies whatever no reader is using
      // instead of failing on the first reader it meets. `journal_size_limit`
      // shrinks the file once the frames have been applied.
      const checkpoint = database.checkpoint("PASSIVE");
      console.info("[store-worker.migrate]", JSON.stringify({
        stage: "wal.drained", elapsedMs: Date.now() - startedAt, ...checkpoint
      }));
      if (checkpoint.busy || checkpoint.checkpointed < checkpoint.log) {
        console.warn("[store-worker.migrate]", JSON.stringify({ stage: "wal.drainIncomplete", ...checkpoint }));
      }
    } catch (error) {
      console.warn("[store-worker.migrate]", JSON.stringify({ stage: "wal.drainFailed", message: error?.message ?? String(error) }));
    } finally {
      try { database?.close(); } catch { /* already closed */ }
    }
  }
  if (verifyReferences) {
    // Deferred until after the parent is told the upgrade succeeded: this is a
    // diagnostic, and it must never delay readiness or fail the upgrade. It
    // opens its own read-only connection so the writer is free to serve.
    let database;
    try {
      database = new NativeDatabase(workerData.dbPath);
      configureStoreDatabase(database, { readOnly: true, readCacheSizeKiB: 8192, readMmapSizeBytes: 0 });
      const violations = verifyProjectIdentityReferences(database);
      // A committed upgrade cannot be rolled back, so a violation is a fact to
      // report rather than a failure to raise.
      if (violations) logError("store-worker.verify", new Error("PROJECT_MIGRATION_FOREIGN_KEY_FAILURE"),
        { stage: "references", violations });
    } catch (error) {
      console.warn("[project-identity]", JSON.stringify({ stage: "references.unverified", message: error?.message ?? String(error) }));
    } finally {
      try { database?.close(); } catch { /* already closed */ }
    }
  }
} catch (error) {
  logError("store-worker.migrate", error, { stage: workerData.operation });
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
      errcode: error?.errcode,
      stack: error?.stack ?? null
    }
  });
}
