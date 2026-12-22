import { randomUUID } from "node:crypto";
import { mkdir, open, stat, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { executeDataRootDatabaseOperation } from "../../runtime/dataRootDatabaseOperations.mjs";
import { atomicWriteJson } from "../../runtime/dataRootLayout.mjs";
import { NativeDatabase } from "../nativeDatabase.mjs";
import { configureStoreDatabase } from "../storeDatabaseConnection.mjs";
import { EXPECTED_SCHEMA_VERSION, readSchemaVersion } from "../schemaVersion.mjs";
import { loadMigrationSteps } from "./runVersionedMigrations.mjs";
import { inspectSchemaSource, schemaError } from "./verifySchema.mjs";
import { requiresIdentityBackup } from "./versionRules.mjs";

export function checkUpgradeSpace(bytes, source, destination) {
  // Reserve one complete SQLite snapshot plus room for a table rebuild
  // and its WAL. Account separately when a backup lives on another volume.
  const margin = 64 * 1024 * 1024;
  function requireBytes(volume, required, label) {
    const available = volume.bavail * volume.bsize;
    if (!Number.isFinite(available) || available < required) {
      throw schemaError("SCHEMA_NO_SPACE", `${label} requires ${required} bytes, available ${available} bytes`);
    }
  }
  if (source.dev === destination.dev) requireBytes(source, bytes * 3 + margin, "Upgrade and backup");
  else {
    requireBytes(source, bytes * 2 + margin, "Database upgrade");
    requireBytes(destination, bytes + margin, "Database backup");
  }
}

async function volume(path) {
  const [file, filesystem] = await Promise.all([stat(path), statfs(path)]);
  return { dev: file.dev, ino: file.ino, bavail: filesystem.bavail, bsize: filesystem.bsize };
}

// Called only by the migration worker, under the server's data-root ownership.
// A previous attempt's snapshot is never reused across writable lifetimes.
export async function withSchemaBackup({ dbPath }, migrate, report) {
  // Reject a changed implementation before opening the database or recording
  // an upgrade attempt. The migration then runs these same verified steps.
  loadMigrationSteps();
  const file = await stat(dbPath).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file?.size) return migrate();
  const db = new NativeDatabase(dbPath);
  let operation, statusPath;
  const save = (state, details = {}) => atomicWriteJson(statusPath, {
    ...operation, state, updatedAt: new Date().toISOString(), ...details
  });
  try {
    configureStoreDatabase(db, { readOnly: true });
    const { version, populated } = inspectSchemaSource(db);
    if (populated && requiresIdentityBackup(version, EXPECTED_SCHEMA_VERSION)) {
      const operationId = randomUUID();
      // Keep production, development and explicitly isolated paths separate.
      const parent = dirname(dbPath);
      const root = basename(parent) === "database" ? dirname(parent) : parent;
      const directory = join(root, "backups", "schema-upgrades", operationId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      statusPath = join(directory, "operation.json");
      const backup = join(directory, "before.sqlite");
      operation = { operationId, sourceVersion: version, targetVersion: EXPECTED_SCHEMA_VERSION,
        source: { dev: file.dev, ino: file.ino }, backup, startedAt: new Date().toISOString() };
      await save("backing_up");
      const notify = (step, completed = 0, total = 1) => report({ phase: "backup", step, completed, total,
        sourceVersion: version, targetVersion: EXPECTED_SCHEMA_VERSION, operationId });
      notify("capacity");
      const revision = db.get("PRAGMA data_version").data_version;
      const bytes = db.get("PRAGMA page_count").page_count * db.get("PRAGMA page_size").page_size;
      checkUpgradeSpace(bytes, await volume(dbPath), await volume(directory));
      const reserved = await open(backup, "wx", 0o600);
      await reserved.close();
      let last = 0;
      await executeDataRootDatabaseOperation("backup", { sourcePath: dbPath, targetPath: backup }, progress => {
        if (Date.now() - last < 1000) return;
        last = Date.now();
        notify("copy", progress.totalPages - progress.remainingPages, progress.totalPages);
      });
      notify("quick_check");
      const verified = await executeDataRootDatabaseOperation("upgradeCheck", { sourcePath: backup, verifyBackup: true });
      const current = await stat(dbPath);
      if (verified.schemaVersion !== version || current.dev !== file.dev || current.ino !== file.ino ||
          db.get("PRAGMA data_version").data_version !== revision) {
        throw schemaError("SCHEMA_BACKUP_MISMATCH", "Source or backup changed during schema preflight");
      }
      await save("migrating");
      notify("verified", 1);
    }
  } catch (error) {
    if (operation) await save("failed_before_write", { code: error.code ?? "BACKUP_FAILED" });
    throw error;
  } finally {
    db.close();
  }
  if (!operation) return migrate();
  try {
    const result = await migrate();
    await save("completed", { actualVersion: result.schemaVersion });
    return { ...result, operationId: operation.operationId };
  } catch (error) {
    let reader, actualVersion;
    try {
      reader = new NativeDatabase(dbPath, { readOnly: true });
      actualVersion = readSchemaVersion(reader);
    } catch { /* Unknown commit state requires recovery as well. */ }
    finally { reader?.close(); }
    await save("recovery_required", { actualVersion, code: error.code ?? "SCHEMA_MIGRATION_FAILED" });
    throw error;
  }
}
