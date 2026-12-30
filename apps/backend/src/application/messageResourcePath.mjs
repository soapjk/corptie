import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const drive = /^[A-Za-z]:[\\/]/u;
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?: *\.|$)/iu;

export function windowsResourceName(name) {
  return !!name && !/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[ .]$/u.test(name) && !reserved.test(name);
}

// Parse with the serving host's path rules. Never resolve a drive-relative
// path against a process working directory or initiate a network share read.
export function messageResourcePath(value, cwd, windows = process.platform === "win32") {
  const path = windows ? win32 : posix;
  let file;
  try {
    if (/^file:/i.test(value)) {
      if (/^file:\/\/[^/]/i.test(value) || new URL(value).host) return null;
      file = fileURLToPath(value, { windows });
    } else {
      file = decodeURIComponent(value);
      if (/^[a-z][a-z0-9+.-]*:/i.test(file) && !(windows && drive.test(file))) return null;
    }
  } catch { return null; }
  if (!file || file.length > 4096 || file.includes("\0") || (!path.isAbsolute(file) && (!cwd || !path.isAbsolute(cwd)))) return null;
  if (windows) {
    if (path.isAbsolute(file) ? !drive.test(file) : !drive.test(cwd)) return null;
    const parts = (drive.test(file) ? file.slice(3) : file).split(/[\\/]/u);
    if (parts.some(part => part !== "." && !windowsResourceName(part))) return null;
  }
  return path.isAbsolute(file) ? path.resolve(file) : path.resolve(cwd, file);
}
