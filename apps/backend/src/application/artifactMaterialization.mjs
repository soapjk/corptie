import { safeFiles } from "../runtime/system/files.mjs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, fsync, realpathSync, write } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { ensureRepositoryLocalState, verifyRepositoryLocalState } from "../runtime/repositoryLocalStateDirectory.mjs";
import { artifactError, checkedArtifactHash } from "./artifactAuthorization.mjs";
import { safeArtifactStoragePath } from "./artifactStorageLayout.mjs";

const writeChunk = promisify(write);
const syncFile = promisify(fsync);

export function assertArtifactPromotionSize(version) {
  if (version.byteLength > 16 * 1024 * 1024) throw artifactError("ARTIFACT_EXPORT_LIMIT", "Repository promotion is limited to 16 MiB.", 413);
}

function failure(code, message) { return Object.assign(new Error(message), { code, status: 409 }); }

// Ordinary export confirmation is not permission to create repository files.
// Check actual Workspace roots, not git_repositories.path (the common .git
// directory). Also recognize unregistered repositories and symlink aliases.
export async function assertArtifactExportOutsideProjects({ destinationPath, projectRoots = [] }) {
  const requested = resolve(destinationPath);
  let cursor = requested;
  const missing = [];
  let existing;
  for (;;) {
    try { existing = await realpath(cursor); break; }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing.unshift(basename(cursor));
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      cursor = parent;
    }
  }
  const canonical = join(existing, ...missing);
  const inside = (path, root) => {
    const difference = relative(root, path);
    return difference === "" || (difference !== ".." && !difference.startsWith(`..${sep}`) && !difference.startsWith(sep));
  };
  const reject = () => { throw failure("ARTIFACT_PROJECT_EXPORT_FORBIDDEN", "Document export cannot write into a project. Use fixed-version materialization under .corptie/artifacts/, or exact user-authorized repository promotion for Git tracking."); };
  for (const root of new Set(projectRoots.filter(Boolean))) {
    const lexicalRoot = resolve(root);
    const canonicalRoot = await realpath(lexicalRoot).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return lexicalRoot;
    });
    if (inside(requested, lexicalRoot) || inside(canonical, canonicalRoot)) reject();
  }
  let directory = (await stat(existing)).isDirectory() ? existing : dirname(existing);
  for (;;) {
    const marker = await lstat(join(directory, ".git")).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (marker) reject();
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

export async function publishArtifactRepositoryFile({ cwd, path, content }) {
  if (!cwd) throw failure("ARTIFACT_WORKSPACE_REQUIRED", "The authenticated Session has no workspace.");
  if (!path || path.includes("\\") || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === ".." || [".git", ".corptie"].includes(part.toLowerCase()))) {
    throw failure("ARTIFACT_PATH_INVALID", "Unsafe repository target.");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = await promisify(execFile)("git", ["-C", await realpath(cwd), "rev-parse", "--show-toplevel"],
    { env, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
  const root = await realpath(result.stdout.trim());
  safeFiles().writeNewFile(root, path, content);
  return { repositoryPath: root, path };
}

async function copyVersion(sourcePath, fd, version, expectedHash) {
  const changed = () => failure("ARTIFACT_VERSION_HASH_MISMATCH", "The fixed Artifact content changed.");
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = await source.stat({ bigint: true });
    if (!initial.isFile() || initial.size !== BigInt(version.byteLength)) throw changed();
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, version.byteLength));
    const hash = createHash("sha256");
    let byteLength = 0;
    while (byteLength < version.byteLength) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, version.byteLength - byteLength), null);
      if (!bytesRead) throw changed();
      hash.update(buffer.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await writeChunk(fd, buffer, offset, bytesRead - offset, null);
        if (!bytesWritten) throw failure("ARTIFACT_WRITE_FAILED", "Writing the working copy stopped.");
        offset += bytesWritten;
      }
      byteLength += bytesRead;
    }
    const final = await source.stat({ bigint: true });
    if (initial.size !== final.size || initial.mtimeNs !== final.mtimeNs || initial.ctimeNs !== final.ctimeNs) throw changed();
    const contentHash = checkedArtifactHash(expectedHash, version.contentHash, hash.digest("hex"));
    await syncFile(fd);
    return { byteLength, contentHash };
  } finally { await source.close(); }
}

export async function materializeArtifactFile({ cwd, relativePath, contentRoot, version, contentHash, beforePublish }) {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\\")
    || relativePath.includes("\0") || relativePath.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || part.toLowerCase() === ".gitignore")) {
    throw failure("ARTIFACT_PATH_INVALID", "Use a nonempty safe path relative to .corptie, excluding Git control files.");
  }
  if (!relativePath.startsWith("artifacts/") || relativePath.length === "artifacts/".length) {
    throw failure("ARTIFACT_PATH_INVALID", "Artifact files must be materialized under .corptie/artifacts/; use path=artifacts/<name>.");
  }
  if (!cwd) throw failure("ARTIFACT_WORKSPACE_REQUIRED", "The authenticated Session has no bound workspace.");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = await promisify(execFile)("git", ["-C", realpathSync(cwd), "rev-parse", "--show-toplevel"],
    { env, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
  const root = realpathSync(result.stdout.trim());
  let sourcePath;
  try {
    const localState = await ensureRepositoryLocalState(root, { scope: "worktreeLocal" });
    const details = await safeFiles().streamLocalStateFile(root, relativePath, localState.nativeReceipt, async fd => {
      sourcePath = safeArtifactStoragePath(contentRoot, version.storageKey);
      const copied = await copyVersion(sourcePath, fd, version, contentHash);
      const verified = await verifyRepositoryLocalState(localState);
      if (verified.gitStatus !== "ignored-untracked") throw failure("ARTIFACT_NOT_IGNORED", "The bound Git workspace changed.");
      await beforePublish({ cwd, storageKey: version.storageKey, byteLength: copied.byteLength, contentHash: copied.contentHash });
      return copied;
    });
    return { path: join(root, ".corptie", relativePath), repositoryPath: root, gitIgnored: true, gitTracked: false, ...details };
  } catch (error) {
    if (error.code === "LOCAL_STATE_TRACKED") throw failure("ARTIFACT_CORPTIE_TRACKED", error.message);
    if (["LOCAL_STATE_IGNORE_CONFLICT", "LOCAL_STATE_NOT_IGNORED"].includes(error.code)) throw failure("ARTIFACT_NOT_IGNORED", error.message);
    if (["ENOSPC", "EDQUOT"].includes(error.code)) throw failure("ARTIFACT_WRITE_FAILED", "Insufficient disk space for the working copy.");
    if (sourcePath && error.path === sourcePath) throw failure("ARTIFACT_MATERIALIZE_UNAVAILABLE", "Cannot read the fixed Artifact file (" + error.code + ").");
    const code = /^(ARTIFACT_[A-Z_]+):/.exec(error.message ?? "")?.[1];
    if (code) error.code = code;
    throw error;
  }
}
