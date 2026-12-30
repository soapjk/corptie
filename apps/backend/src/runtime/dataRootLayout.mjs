import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  statfs,
  stat,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { dataRootDatabaseOperation } from "./dataRootDatabasePort.mjs";
import { safeDescendant, migrationError } from "./dataRootMigrationPaths.mjs";

export const DATA_ROOT_FIELD = "dataRoot";

export function defaultCorptieDataRoot(options = {}) {
  return resolve(options.homeDir ?? os.homedir(), ".corptie");
}

export function resolveDataRootLayout(dataRoot, environment = "production") {
  const root = resolveRequiredDirectory(dataRoot, "Data root");
  const environmentName = normalizeEnvironment(environment);
  const environmentRoot = environmentName === "development" ? join(root, "development") : root;
  return Object.freeze({
    dataRoot: root,
    environment: environmentName,
    environmentRoot,
    databaseDirectory: join(environmentRoot, "database"),
    databasePath: join(environmentRoot, "database", "corptie.sqlite"),
    securityDirectory: join(environmentRoot, "security"),
    configDirectory: join(environmentRoot, "config"),
    configPath: join(environmentRoot, "config", "settings.json"),
    temporaryDirectory: join(environmentRoot, "tmp"),
    logsDirectory: join(environmentRoot, "logs"),
    artifactsDirectory: join(environmentRoot, "artifacts"),
    chatResourcesDirectory: join(environmentRoot, "chat-resources"),
    runtimeDirectory: join(environmentRoot, "runtimes"),
    worktreesDirectory: join(environmentRoot, "worktrees"),
    backupsDirectory: join(environmentRoot, "backups"),
    stateDirectory: join(environmentRoot, "state")
  });
}

export async function ensureDataRootLayout(layout) {
  for (const directory of [
    layout.dataRoot,
    layout.environmentRoot,
    layout.databaseDirectory,
    layout.securityDirectory,
    layout.configDirectory,
    layout.temporaryDirectory,
    layout.logsDirectory,
    layout.artifactsDirectory,
    layout.chatResourcesDirectory,
    layout.runtimeDirectory,
    layout.worktreesDirectory,
    layout.backupsDirectory,
    layout.stateDirectory
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
}

export async function migrateDataRoot({
  sourceLayout,
  targetLayout,
  sourceDatabasePath = sourceLayout.databasePath,
  keyTables = ["projects", "tasks", "sessions", "artifact_versions"],
  beforeCommit,
  afterCommit,
  onPhase
}) {
  assertDistinctRoots(sourceLayout.dataRoot, targetLayout.dataRoot);
  await assertTargetEmpty(targetLayout.dataRoot);
  await assertAvailableSpace(sourceLayout.dataRoot, dirname(targetLayout.dataRoot));
  await mkdir(dirname(targetLayout.dataRoot), { recursive: true, mode: 0o700 });
  const stagingRoot = join(
    dirname(targetLayout.dataRoot),
    `.${basename(targetLayout.dataRoot)}.corptie-migration-${randomUUID()}`
  );
  const stagingLayout = resolveDataRootLayout(stagingRoot, targetLayout.environment);
  let committed = false;
  try {
    await onPhase?.("copying");
    const sourceFileManifest = await createMigrationFileManifest(sourceLayout);
    const manifestPaths = manifestPathSets(sourceFileManifest);
    await cp(sourceLayout.dataRoot, stagingRoot, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
      filter: (source) => shouldCopyManifestPath(sourceLayout.dataRoot, source, manifestPaths)
    });
    await ensureDataRootLayout(stagingLayout);
    await mkdir(dirname(stagingLayout.databasePath), { recursive: true, mode: 0o700 });
    await dataRootDatabaseOperation("backup", { sourcePath: sourceDatabasePath, targetPath: stagingLayout.databasePath });
    await syncFile(stagingLayout.databasePath);

    await onPhase?.("verifying");
    const verification = await verifyMigratedDataRoot({
      sourceLayout,
      targetLayout: stagingLayout,
      keyTables,
      sourceFileManifest
    });
    if (beforeCommit) await beforeCommit({ stagingLayout, verification });
    await onPhase?.("switching");
    if (await pathExists(targetLayout.dataRoot)) await rmdir(targetLayout.dataRoot);
    await rename(stagingRoot, targetLayout.dataRoot);
    committed = true;
    const committedLayout = resolveDataRootLayout(targetLayout.dataRoot, targetLayout.environment);
    if (afterCommit) await afterCommit({ targetLayout: committedLayout, verification });
    return { ...verification, sourceDataRoot: sourceLayout.dataRoot, dataRoot: committedLayout.dataRoot };
  } catch (error) {
    error.migrationStagingRoot = stagingRoot;
    error.migrationCommitted = committed;
    throw error;
  }
}

export async function preflightDataRootMigration({ sourceLayout, targetLayout, sourceDatabasePath }) {
  assertDistinctRoots(sourceLayout.dataRoot, targetLayout.dataRoot);
  await assertTargetEmpty(targetLayout.dataRoot);
  await mkdir(dirname(targetLayout.dataRoot), { recursive: true, mode: 0o700 });
  const [space, sourceArtifacts] = await Promise.all([
    assertAvailableSpace(sourceLayout.dataRoot, dirname(targetLayout.dataRoot)),
    sourceDatabasePath
      ? dataRootDatabaseOperation("preflight", { sourcePath: sourceDatabasePath, artifactsDirectory: sourceLayout.artifactsDirectory,
          ...(process.platform==="win32" && {windowsRoot:sourceLayout.dataRoot}) })
      : Promise.resolve({ count: 0, bytes: 0 })
  ]);
  return {
    sourceBytes: space.sourceBytes,
    availableBytes: space.availableBytes,
    sourceArtifactCount: sourceArtifacts.count,
    sourceArtifactBytes: sourceArtifacts.bytes
  };
}

export async function verifyMigratedDataRoot({ sourceLayout, targetLayout, keyTables = [], sourceFileManifest = null }) {
  const database = await dataRootDatabaseOperation("verify", {
    sourcePath: sourceLayout.databasePath, targetPath: targetLayout.databasePath,
    artifactsDirectory: targetLayout.artifactsDirectory, keyTables
  });
  const files = await verifyCopiedFiles(targetLayout, sourceFileManifest ?? await createMigrationFileManifest(sourceLayout));
  return { ...database, verifiedFileCount: files.count, verifiedFileBytes: files.bytes };
}

export async function atomicWriteJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await syncFile(temporaryPath);
  await rename(temporaryPath, path);
}

function resolveRequiredDirectory(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} is required.`);
  const trimmed = value.trim();
  if (!isAbsolute(trimmed)) throw new TypeError(`${label} must be an absolute path.`);
  return resolve(trimmed);
}

function assertDistinctRoots(source, target) {
  const from = resolve(source);
  const to = resolve(target);
  if (from === to) throw migrationError("DATA_ROOT_UNCHANGED", "The requested data root is already active.");
  if (to.startsWith(`${from}${sep}`) || from.startsWith(`${to}${sep}`)) {
    throw migrationError("DATA_ROOT_NESTED", "The new data root cannot contain, or be contained by, the active data root.");
  }
}

async function assertTargetEmpty(path) {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) throw migrationError("DATA_ROOT_TARGET_INVALID", "The new data root exists and is not a directory.");
    if ((await readdir(path)).length > 0) {
      throw migrationError("DATA_ROOT_TARGET_NOT_EMPTY", "The new data root must be empty so existing files are never overwritten.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function assertAvailableSpace(sourceRoot, targetParent) {
  const [sourceBytes, filesystem] = await Promise.all([
    directoryBytes(sourceRoot),
    statfs(targetParent)
  ]);
  const availableBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
  // SQLite backup and copy-on-write files can briefly require more than the
  // exact source size. Keep a bounded 10% margin plus 64 MiB.
  const requiredBytes = Math.ceil(sourceBytes * 1.1) + 64 * 1024 * 1024;
  if (!Number.isFinite(availableBytes) || availableBytes < requiredBytes) {
    const error = migrationError("DATA_ROOT_INSUFFICIENT_SPACE", "The target filesystem does not have enough free space for a verified migration.");
    error.statusCode = 507;
    error.details = { sourceBytes, requiredBytes, availableBytes };
    throw error;
  }
  return { sourceBytes, requiredBytes, availableBytes };
}

async function directoryBytes(root) {
  let bytes = 0;
  for (const path of await listFiles(root)) bytes += Number((await stat(path)).size);
  return bytes;
}

function isSQLiteTransientPath(path, databasePath) {
  const resolved = resolve(path);
  return resolved === resolve(databasePath)
    || resolved === `${resolve(databasePath)}-wal`
    || resolved === `${resolve(databasePath)}-shm`;
}

export async function createMigrationFileManifest(sourceLayout) {
  const sourceFiles = await listFiles(sourceLayout.dataRoot);
  const entries = [];
  for (const sourcePath of sourceFiles) {
    if (isSQLiteTransientPath(sourcePath, sourceLayout.databasePath)) continue;
    const relativePath = relative(sourceLayout.dataRoot, sourcePath);
    const sourceHash = await fileHash(sourcePath);
    entries.push({ relativePath, hash: sourceHash.hash, bytes: sourceHash.bytes });
  }
  return Object.freeze(entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath)).map(Object.freeze));
}

async function verifyCopiedFiles(targetLayout, sourceFileManifest) {
  let count = 0;
  let bytes = 0;
  for (const expected of sourceFileManifest) {
    const targetPath = safeDescendant(targetLayout.dataRoot, expected.relativePath);
    let targetHash;
    try { targetHash = await fileHash(targetPath); }
    catch (cause) {
      const error = migrationError("DATA_ROOT_FILE_MISSING", `Migrated snapshot file is missing or unreadable: ${expected.relativePath}`);
      error.cause = cause;
      throw error;
    }
    if (expected.hash !== targetHash.hash || expected.bytes !== targetHash.bytes) {
      throw migrationError("DATA_ROOT_FILE_INTEGRITY_FAILED", `Migrated file failed integrity verification: ${expected.relativePath}`);
    }
    count += 1;
    bytes += targetHash.bytes;
  }
  return { count, bytes };
}

function manifestPathSets(manifest) {
  const files = new Set();
  const directories = new Set([""]);
  for (const entry of manifest) {
    files.add(entry.relativePath);
    let current = dirname(entry.relativePath);
    while (current !== "." && current !== "") {
      directories.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return { files, directories };
}

function shouldCopyManifestPath(sourceRoot, source, manifestPaths) {
  const relativePath = relative(sourceRoot, source);
  return relativePath === "" || manifestPaths.files.has(relativePath) || manifestPaths.directories.has(relativePath);
}

async function listFiles(root) {
  const result = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) result.push(path);
    }
  }
  if (await pathExists(root)) await visit(root);
  return result;
}

async function fileHash(path) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { hash: hash.digest("hex"), bytes };
}

async function syncFile(path) {
  const handle = await open(path, "r+");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function pathExists(path) {
  try { await access(path); return true; } catch { return false; }
}

function normalizeEnvironment(value = "") {
  const normalized = String(value || "").toLowerCase();
  return normalized === "dev" || normalized === "development" ? "development" : "production";
}
