import { windowsResourceName } from "./messageResourcePath.mjs";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, isAbsolute, join, parse, resolve } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";

const unavailable = () => deviceError("WORKSPACE_FILE_UNAVAILABLE", 404);
const changed = () => deviceError("WORKSPACE_FILE_CHANGED", 409);
const invalid = () => deviceError("INVALID_WORKSPACE_FILE_REQUEST", 400);
const digest = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const maxBytes = 4 * 1024 * 1024;
const types = new Map(Object.entries({
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic", ".csv": "text/csv",
  ".json": "application/json", ".md": "text/markdown",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
}));

export function canReadWorkspaceFiles(identity, devices) {
  return identity.desktopOwner === true || (identity.sshWorkspace === true && identity.workspaceOwner === true)
    || (identity.pairedDevice === true && !identity.cloudWorkspace &&
      devices.some(device => device.id === identity.deviceId && !device.revoked && device.workspaceFiles === true));
}

function visible(name) {
  return name && (process.platform !== "win32" || windowsResourceName(name)) && !name.startsWith(".") && !/[\/\\:\x00-\x1f\x7f\ufffd\u202a-\u202e\u2066-\u2069]|[ .]$/u.test(name)
    && !/^(?:id_(?:rsa|ed25519|dsa|ecdsa)|credentials|secrets?)(?:\.|$)|\.(?:pem|key|pfx|p12|keychain|kdbx|sqlite|db)$/i.test(name);
}

function validate(input) {
  if (!input || !["list", "read"].includes(input.action) || typeof input.path !== "string" || input.path.length > 4096 ||
      Object.keys(input).some(k => !["action", "path", "binding", "cursor"].includes(k)) ||
      (input.action === "read" && (!input.path || input.cursor !== undefined)) ||
      ((input.path || input.cursor !== undefined || input.binding !== undefined) &&
        (typeof input.binding !== "string" || !/^[0-9a-f]{64}$/.test(input.binding))) ||
      (input.cursor !== undefined && (typeof input.cursor !== "string" || !/^[1-9]\d{0,7}:[0-9a-f]{64}$/.test(input.cursor)))) throw invalid();
  const parts = input.path ? input.path.split("/") : [];
  if (parts.length > 64 || !parts.every(visible)) throw invalid();
  return parts;
}

// Do not retain open directories between requests or scan descendants. A
// directory change invalidates the continuation, never silently shifts rows.
async function list(path, info, cursor) {
  const revision = digest([path, info.dev, info.ino, info.mtimeMs, info.ctimeMs]);
  const [start, expected] = cursor?.split(":") ?? ["0", revision];
  if (expected !== revision) throw changed();
  const entries = [];
  let index = 0;
  for await (const entry of await opendir(path)) {
    if (++index <= Number(start)) continue;
    if (!visible(entry.name) || (!entry.isFile() && !entry.isDirectory())) continue;
    if (entries.length === 128) return { entries, nextCursor: (index - 1) + ":" + revision };
    entries.push({ name: entry.name, directory: entry.isDirectory() });
  }
  return { entries, nextCursor: null };
}

function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.size === b.size;
}

async function read(path, info) {
  if (!info.isFile() || info.nlink !== 1) throw unavailable();
  if (info.size > maxBytes) throw deviceError("WORKSPACE_FILE_TOO_LARGE", 413);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!same(info, await file.stat())) throw changed();
    const data = Buffer.alloc(info.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    if (!same(info, await file.stat())) throw changed();
    const mimeType = types.get(extname(path).toLowerCase()) ??
      (data.includes(0) ? "application/octet-stream" : "text/plain");
    return { mimeType, dataBase64: data.toString("base64") };
  } finally { await file.close(); }
}

export async function workspaceFiles(input, getBinding) {
  const parts = validate(input);
  const scope = await getBinding();
  if (!scope?.root || !isAbsolute(scope.root) || scope.root === parse(scope.root).root ||
      resolve(scope.root) !== scope.root) throw unavailable();
  try {
    const root = await lstat(scope.root);
    if (!root.isDirectory() || await realpath(scope.root) !== scope.root) throw unavailable();
    const binding = digest([scope, root.dev, root.ino]);
    if (input.binding && binding !== input.binding) throw changed();
    let path = scope.root, info = root;
    for (const name of parts) {
      if (!info.isDirectory()) throw unavailable();
      path = join(path, name);
      info = await lstat(path);
      if (info.isSymbolicLink() || info.dev !== root.dev) throw unavailable();
    }
    if (await realpath(path) !== path) throw unavailable();
    if (input.action === "list" && !info.isDirectory()) throw unavailable();
    const result = input.action === "list" ? await list(path, info, input.cursor) : await read(path, info);
    const current = await lstat(scope.root);
    if (current.dev !== root.dev || current.ino !== root.ino || await realpath(path) !== path ||
        !same(info, await lstat(path)) || digest([await getBinding(), current.dev, current.ino]) !== binding) throw changed();
    return { schemaVersion: 1, binding, ...result };
  } catch (error) {
    // OS failures can include absolute host paths.
    if (error.status) throw error;
    throw unavailable();
  }
}
