import { access, constants, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";

const settingsKey = "client-project-directory-roots";

export async function projectDirectoryRoots(store, identity) {
  if (identity?.cloudWorkspace) return store?.hostDirectories?.cloud?.roots ?? [];
  if (store?.hostDirectories && identity?.desktopOwner) return [homedir()];
  if (store?.hostDirectories) return store.hostDirectories.roots;
  if (identity?.sshWorkspace) return [parse(homedir()).root];
  const settings = await store?.getRuntimeState?.(settingsKey);
  if (settings) return settings.roots;
  const legacyRoot = process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
  return [legacyRoot && isAbsolute(legacyRoot) ? legacyRoot : homedir()];
}

function directoryError(error) {
  if (error.code === "EACCES" || error.code === "EPERM") throw deviceError("DIRECTORY_ACCESS_DENIED", 403);
  if (["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(error.code)) throw deviceError("DIRECTORY_UNAVAILABLE", 404);
  throw error;
}

async function existingDirectory(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw deviceError("INVALID_DIRECTORY", 400);
  const canonical = await realpath(path).catch(directoryError);
  if (!(await stat(canonical).catch(directoryError)).isDirectory()) throw deviceError("INVALID_DIRECTORY", 400);
  return canonical;
}

export async function saveProjectDirectoryRoots(store, roots, revalidate) {
  if (store?.hostDirectories) throw deviceError("DIRECTORY_ACCESS_DENIED", 403);
  if (!Array.isArray(roots) || !roots.length || roots.length > 64) throw deviceError("INVALID_DIRECTORY", 400);
  const canonical = [...new Set(await Promise.all(roots.map(existingDirectory)))];
  revalidate();
  await store.setRuntimeState(settingsKey, { roots: canonical });
  return canonical;
}

function contains(root, canonical) {
  const suffix = relative(root, canonical);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

export async function resolveProjectDirectory(path, store, identity) {
  if (identity?.cloudWorkspace) {
    const cloud = store?.hostDirectories?.cloud;
    if (!cloud) throw deviceError("DIRECTORY_ACCESS_DENIED", 403);
    return cloud.resolve(path).catch(directoryError);
  }
  if (store?.hostDirectories && !identity?.desktopOwner) return store.hostDirectories.resolve(path).catch(directoryError);
  // Start at the SSH account's home and allow navigation up to the filesystem root.
  if (identity?.sshWorkspace || (store?.hostDirectories && identity?.desktopOwner)) {
    const canonical = await existingDirectory(path ?? homedir());
    const parent = dirname(canonical);
    return { path: canonical, parent: parent === canonical ? null : parent };
  }
  const roots = await projectDirectoryRoots(store);
  const canonical = await existingDirectory(path ?? roots[0]);
  for (const entry of roots) {
    const root = await realpath(entry).catch(() => null);
    if (root && contains(root, canonical)) return { path: canonical, parent: canonical === root ? null : dirname(canonical) };
  }
  throw deviceError("DIRECTORY_OUTSIDE_ROOT", 403);
}

// A picker hint only. Initialization always rechecks the exact submitted path.
// Inspect just the open directory and, for a linked worktree, its possible main
// checkout. Never enumerate sibling worktrees or expose an unverified path.
async function projectGitRestriction(path, store, identity) {
  const options = { timeoutMs: 1500 };
  const anchor = await inspectGitWorkspace(path, options).catch(() => null);
  if (!anchor || (anchor.isMain && anchor.canonicalPath === path)) return null;
  const kind = anchor.isMain ? "subdirectory" : "linkedWorktree";
  const candidate = anchor.isMain ? anchor.canonicalPath : dirname(anchor.commonGitDirCanonicalPath);
  try {
    const main = await resolveProjectDirectory(candidate, store, identity);
    if (main.path !== candidate || main.path === path) return { kind };
    await access(main.path, constants.R_OK | constants.X_OK);
    const verified = anchor.isMain ? anchor : await inspectGitWorkspace(main.path, options);
    if (verified.isMain && verified.canonicalPath === main.path && verified.repositoryId === anchor.repositoryId) {
      if (!anchor.isMain && anchor.canonicalPath === path) return null;
      return { kind, mainPath: main.path };
    }
  } catch {
    // A missing, inaccessible or out-of-scope main checkout must not break browsing.
  }
  return { kind };
}

export async function browseProjectDirectory(path, store, identity, { checkProjectRoot = false } = {}) {
  const current = await resolveProjectDirectory(path, store, identity);
  const [entries, restriction] = await Promise.all([
    readdir(current.path, { withFileTypes: true }).catch(directoryError),
    checkProjectRoot ? projectGitRestriction(current.path, store, identity) : null
  ]);
  const directories = [];
  for (const entry of entries) {
    if (entry.isDirectory()) directories.push(entry.name);
    else if (!store?.hostDirectories && identity?.sshWorkspace && entry.isSymbolicLink()) {
      const target = await stat(join(current.path, entry.name)).catch(() => null);
      if (target?.isDirectory()) directories.push(entry.name);
    }
  }
  if (store?.hostDirectories) {
    const after = await resolveProjectDirectory(current.path, store, identity);
    if (after.identity !== current.identity || after.path !== current.path) throw deviceError("DIRECTORY_ACCESS_DENIED", 403);
    const format = store.hostDirectories.display;
    if (restriction?.mainPath) restriction.mainPath = format(restriction.mainPath);
    return { schemaVersion: 1, path: format(current.path), parent: format(current.parent), directories: directories.sort(),
      ...(restriction && { gitRestriction: restriction }) };
  }
  return { schemaVersion: 1, ...current, directories: directories.sort(),
    ...(restriction && { gitRestriction: restriction }) };
}
