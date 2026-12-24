import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Windows also considers "\foo" absolute. Do not resolve drive-relative
// paths, network/device namespaces or NTFS streams under the service account.
export function isWindowsLocalPath(path) {
  if (typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path) || path.length > 4096) return false;
  const parts = path.slice(3).split(/[\\/]/);
  if (!parts.at(-1)) parts.pop();
  for (const part of parts) {
    if (!part || /[<>:"|?*\x00-\x1f]|[ .]$/.test(part)
      || /^(?:CON|NUL|PRN|AUX|CONIN\$|CONOUT\$|(?:LPT|COM)[1-9¹²³])(?:[ .]|$)/i.test(part)) return false;
  }
  return true;
}

export function isAbsoluteWorkspacePath(path, platform = process.platform) {
  return platform === "win32" ? isWindowsLocalPath(path) : typeof path === "string" && path.startsWith("/") && !path.includes("\0");
}

export function defaultWorkspacePath(options = {}) {
  const environment = options.environment ?? process.env;
  const home = options.home ?? homedir();
  const configured = String(environment.CORPTIE_DEFAULT_WORKSPACE ?? "").trim();
  if (configured && isAbsoluteWorkspacePath(configured)) {
    return resolve(configured);
  }
  return resolve(join(home, "corptie"));
}

export function sessionWorkspacePath(value, options = {}) {
  const requested = typeof value === "string" ? value.trim() : "";
  if (!requested) {
    return defaultWorkspacePath(options);
  }
  if (!isAbsoluteWorkspacePath(requested)) {
    const error = new Error("Workspace path must be absolute.");
    error.code = "INVALID_WORKSPACE_PATH";
    throw error;
  }
  return resolve(requested);
}
