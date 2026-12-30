import { win32 } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { stat } from "node:fs/promises";
import { safeDescendant, migrationError } from "./dataRootMigrationPaths.mjs";
import { readBackendUpgradeBlockers, readDataRootMigrationBlockers } from "../store/dataRootMigrationBlockers.mjs";
import { SESSION_IDENTITY_VERSION } from "../store/migrations/versionRules.mjs";

export async function executeDataRootDatabaseOperation(method, input, onBackupProgress) {
  if (isMainThread) throw migrationError("DATABASE_THREAD_BOUNDARY", "Data-root database work requires a Worker.");
  const source = new DatabaseSync(input.sourcePath, { readOnly: method !== "checkpoint" });
  let target;
  try {
    source.exec("PRAGMA busy_timeout=1000");
    if (method === "upgradeCheck") {
      if (input.verifyBackup) assertDatabaseIntegrity(source, "backup");
      const schemaVersion = source.prepare("PRAGMA user_version").get().user_version;
      // Crossing the identity migration needs full quiescence. In particular,
      // do not interpret pre-migration rows as resumable Session messages.
      const inspect = schemaVersion < SESSION_IDENTITY_VERSION ? readDataRootMigrationBlockers : readBackendUpgradeBlockers;
      const blockers = input.checkIdle ? inspect({
        selectOne: (sql, args) => source.prepare(sql).get(...args)
      }) : [];
      return { schemaVersion, blockers };
    }
    if (method === "backup") {
      await backup(source, input.targetPath, onBackupProgress ? { rate: 1024, progress: onBackupProgress } : {});
      return { backedUp: true };
    }
    if (method === "checkpoint") {
      const result = source.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (Number(result.busy) !== 0) throw migrationError("DATA_ROOT_DATABASE_BUSY", "Checkpoint could not drain outstanding readers.");
      return { checkpointed: true };
    }
    if (method === "preflight") {
      if (input.windowsRoot) checkWindowsDataLinks(source,input.windowsRoot);
      return await verifySourceArtifacts(source, input.artifactsDirectory);
    }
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
    "SELECT artifact_id, version, storage_key FROM artifact_versions WHERE storage_key IS NOT NULL"
  ).all();
  let bytes = 0;
  for (const version of versions) {
    const path = safeDescendant(artifactsDirectory, String(version.storage_key));
    let info;
    try {
      info = await stat(path);
      if (!info.isFile()) throw new Error("Expected an Artifact file.");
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
    bytes += info.size;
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


// A copied Git worktree would still point at the original checkout. Managed
// installations likewise retain absolute command and cleanup paths. Never
// activate a root whose runtime would keep modifying the retained copy.
export function checkWindowsDataLinks(db,root) {
  const references = [
    "SELECT path,canonical_path,git_dir FROM git_worktrees WHERE availability <> 'missing'",
    "SELECT canonical_root_path FROM workspaces",
    "SELECT source,cache_path,managed_package_path FROM skill_registry",
    "SELECT package_root,cwd,command FROM mcp_server_registry",
    "SELECT package_root FROM mcp_server_package_versions"
  ];
  for (const query of references) {
    for (const row of db.prepare(query).iterate()) {
      for (const path of Object.values(row)) {
        if (typeof path!=="string" || !win32.isAbsolute(path)) continue;
        const relative=win32.relative(root,path);
        if (!win32.isAbsolute(relative) && relative!==".." && !relative.startsWith("..\\")) {
          throw migrationError("DATA_ROOT_ATTACHED_PATHS","A registered workspace or package is still bound to this root.");
        }
      }
    }
  }
}
