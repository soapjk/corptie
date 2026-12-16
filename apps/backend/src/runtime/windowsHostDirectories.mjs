import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep, win32 } from "node:path";
import { deviceError } from "../application/clientDeviceAuthority.mjs";

const invalid = () => deviceError("INVALID_DIRECTORY", 400);
const denied = () => deviceError("DIRECTORY_ACCESS_DENIED", 403);

// Windows also considers "\foo" absolute. Do not resolve drive-relative
// paths, network/device namespaces or NTFS streams under the service account.
export function windowsLocalPath(path) {
  if (typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path) || path.length > 4096) throw invalid();
  const parts = path.slice(3).split(/[\\/]/);
  if (!parts.at(-1)) parts.pop();
  for (const part of parts) {
    if (!part || /[<>:"|?*\x00-\x1f]|[ .]$/.test(part)
      || /^(?:CON|NUL|PRN|AUX|CONIN\$|CONOUT\$|(?:LPT|COM)[1-9¹²³])(?:[ .]|$)/i.test(part)) throw invalid();
  }
  return win32.normalize(path);
}

export function hostDisplayPath(path) {
  return path?.replaceAll("\\", "/") ?? null;
}

function within(root, path) {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

async function directoryIdentity(path) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw denied();
  return [String(info.dev), String(info.ino)].join(":");
}

async function checkComponents(base, target) {
  let cursor = base;
  let identity = await directoryIdentity(cursor);
  for (const component of relative(base, target).split(sep).filter(Boolean)) {
    cursor = join(cursor, component);
    identity = await directoryIdentity(cursor);
  }
  return identity;
}

function localPath(value) {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) throw invalid();
  return resolve(process.platform === "win32" ? windowsLocalPath(value) : value);
}

// Only the local setup command can choose roots. Pin their file identities
// across independent SSH invocations, including replacement at the same path.
export async function captureHostRoots(values) {
  if (!Array.isArray(values) || !values.length || values.length > 64) throw invalid();
  const roots = [];
  for (const value of values) {
    const requested = localPath(value);
    const identity = await checkComponents(parse(requested).root, requested);
    const path = await realpath(requested);
    if (relative(path, requested) || await directoryIdentity(path) !== identity) throw denied();
    if (!roots.some(root => root.identity === identity)) roots.push({ path, identity });
  }
  return roots;
}

export function hostDirectoryPolicy(roots) {
  return {
    roots: roots.map(root => hostDisplayPath(root.path)),
    display: hostDisplayPath,
    async resolve(value) {
      const path = localPath(value ?? roots[0].path);
      const root = roots.find(entry => within(entry.path, path));
      if (!root) throw deviceError("DIRECTORY_OUTSIDE_ROOT", 403);
      if (await checkComponents(parse(root.path).root, root.path) !== root.identity) throw denied();
      const identity = await checkComponents(root.path, path);
      const canonical = await realpath(path);
      // Require exact component spelling after resolution. A case-sensitive
      // NTFS subtree may contain both Code and code.
      if (!(canonical === root.path || canonical.startsWith(root.path.endsWith(sep) ? root.path : root.path + sep))
          || await directoryIdentity(canonical) !== identity) throw denied();
      return { path: canonical, parent: canonical === root.path ? null : dirname(canonical), identity };
    }
  };
}
