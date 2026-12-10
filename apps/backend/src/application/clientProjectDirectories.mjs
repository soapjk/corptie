import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";

const settingsKey = "client-project-directory-roots";

export async function projectDirectoryRoots(store) {
  const settings = await store?.getRuntimeState?.(settingsKey);
  if (settings) return settings.roots;
  const legacyRoot = process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
  return [legacyRoot && isAbsolute(legacyRoot) ? legacyRoot : homedir()];
}

async function existingDirectory(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw deviceError("INVALID_DIRECTORY", 400);
  const canonical = await realpath(path).catch(() => { throw deviceError("DIRECTORY_UNAVAILABLE", 404); });
  if (!(await stat(canonical)).isDirectory()) throw deviceError("INVALID_DIRECTORY", 400);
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

export async function resolveProjectDirectory(path, store) {
  const roots = await projectDirectoryRoots(store);
  const canonical = await existingDirectory(path ?? roots[0]);
  for (const entry of roots) {
    const root = await realpath(entry).catch(() => null);
    if (root && contains(root, canonical)) return { path: canonical, parent: canonical === root ? null : dirname(canonical) };
  }
  throw deviceError("DIRECTORY_OUTSIDE_ROOT", 403);
}

export async function browseProjectDirectory(path, store) {
  const current = await resolveProjectDirectory(path, store);
  const entries = await readdir(current.path, { withFileTypes: true });
  return { schemaVersion: 1, ...current, directories: entries.filter(entry => entry.isDirectory())
    .map(entry => entry.name).sort() };
}
