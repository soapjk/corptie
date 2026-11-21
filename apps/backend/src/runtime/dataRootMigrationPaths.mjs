import { resolve, sep } from "node:path";

export function safeDescendant(root, child) {
  const base = resolve(root);
  const path = resolve(base, child);
  if (path !== base && !path.startsWith(`${base}${sep}`)) {
    throw migrationError("DATA_ROOT_PATH_ESCAPE", `Persistent path escapes the data root: ${child}`);
  }
  return path;
}

export function migrationError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 409;
  return error;
}

