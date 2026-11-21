import { backup, DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { safeDescendant, migrationError } from "./dataRootMigrationPaths.mjs";

export async function executeDataRootDatabaseOperation(method, input) {
  if (isMainThread) throw migrationError("DATABASE_THREAD_BOUNDARY", "Data-root database work requires a Worker.");
  const source = new DatabaseSync(input.sourcePath, { readOnly: method !== "checkpoint" });
  let target;
  try {
    source.exec("PRAGMA busy_timeout=1000");
    if (method === "backup") {
      await backup(source, input.targetPath);
      return { backedUp: true };
    }
    if (method === "checkpoint") {
      const result = source.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (Number(result.busy) !== 0) throw migrationError("DATA_ROOT_DATABASE_BUSY", "Checkpoint could not drain outstanding readers.");
      return { checkpointed: true };
    }
    if (method === "preflight") return await verifySourceArtifacts(source, input.artifactsDirectory);
    if (method !== "verify") throw migrationError("DATA_ROOT_OPERATION_UNSUPPORTED", "Unsupported data-root database operation.");
    target = new DatabaseSync(input.targetPath, { readOnly: true });
    assertDatabaseIntegrity(source, "source");
    assertDatabaseIntegrity(target, "target");
    const keyRecordCounts = {};
    for (const table of input.keyTables ?? []) {
      const sourceCount = tableCount(source, table), targetCount = tableCount(target, table);
      if (sourceCount !== targetCount) throw migrationError("DATA_ROOT_DATABASE_MISMATCH", `Database record count differs for ${table}: ${sourceCount} != ${targetCount}.`);
      keyRecordCounts[table] = targetCount;
    }
    const artifacts = await verifyArtifacts(target, input.artifactsDirectory);
    return { databaseIntegrity: "ok", keyRecordCounts, artifactCount: artifacts.count, artifactBytes: artifacts.bytes };
  } finally { target?.close(); source.close(); }
}

function assertDatabaseIntegrity(database, label) {
  const result = database.prepare("PRAGMA quick_check").get();
  if (result?.quick_check !== "ok") {
    throw migrationError("DATA_ROOT_DATABASE_INTEGRITY_FAILED", `${label} database failed SQLite quick_check.`);
  }
}

function tableCount(database, table) {
  if (!/^[a-z][a-z0-9_]*$/i.test(table)) throw new TypeError(`Unsafe table name: ${table}`);
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return exists ? Number(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0) : 0;
}

async function verifyArtifacts(database, artifactsDirectory) {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_versions'").get();
  if (!exists) return { count: 0, bytes: 0 };
  const versions = database.prepare(
    "SELECT artifact_id, version, storage_key, content_hash, byte_length FROM artifact_versions WHERE storage_key IS NOT NULL"
  ).all();
  let bytes = 0;
  for (const version of versions) {
    const path = safeDescendant(artifactsDirectory, String(version.storage_key));
    let content;
    try {
      content = await readFile(path);
    } catch (cause) {
      const code = cause?.code === "ENOENT"
        ? "DATA_ROOT_ARTIFACT_MISSING"
        : "DATA_ROOT_ARTIFACT_UNREADABLE";
      const message = cause?.code === "ENOENT"
        ? "Artifact content referenced by the active database is missing."
        : "Artifact content referenced by the active database could not be read.";
      const error = migrationError(code, message);
      error.details = artifactFailureDetails(version);
      error.cause = cause;
      throw error;
    }
    const hash = createHash("sha256").update(content).digest("hex");
    if (hash !== version.content_hash || content.byteLength !== Number(version.byte_length)) {
      const error = migrationError(
        "DATA_ROOT_ARTIFACT_INTEGRITY_FAILED",
        "Artifact content referenced by the active database failed hash or length verification."
      );
      error.details = artifactFailureDetails(version);
      throw error;
    }
    bytes += content.byteLength;
  }
  return { count: versions.length, bytes };
}

async function verifySourceArtifacts(database, artifactsDirectory) {
  assertDatabaseIntegrity(database, "source");
  return verifyArtifacts(database, artifactsDirectory);
}

function artifactFailureDetails(version) {
  return {
    artifactId: String(version.artifact_id),
    version: Number(version.version),
    storageKey: String(version.storage_key)
  };
}

