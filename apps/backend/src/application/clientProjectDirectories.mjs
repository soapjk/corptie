import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";

const settingsKey = "client-project-directory-roots";

export async function projectDirectoryRoots(store, identity) {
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
  // Start at the SSH account's home and allow navigation up to the filesystem root.
  if (identity?.sshWorkspace) {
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

export async function browseProjectDirectory(path, store, identity) {
  const current = await resolveProjectDirectory(path, store, identity);
  const entries = await readdir(current.path, { withFileTypes: true }).catch(directoryError);
  const directories = [];
  for (const entry of entries) {
    if (entry.isDirectory()) directories.push(entry.name);
    else if (identity?.sshWorkspace && entry.isSymbolicLink()) {
      const target = await stat(join(current.path, entry.name)).catch(() => null);
      if (target?.isDirectory()) directories.push(entry.name);
    }
  }
  return { schemaVersion: 1, ...current, directories: directories.sort() };
}
