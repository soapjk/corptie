import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { constants, fchmod } from "node:fs";
import { link, readlink, lstat, mkdir, open, rename, stat, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { windowsLocalState } from "../windowsLocalState.mjs";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32";
const chmodDescriptor = promisify(fchmod);
const native = () => require("../../../native/corptie_native.node");
let files, deletion;

// Keep the native bridge lazy. All callers use the same directory receipts.
export function safeFiles() {
  if (files) return files;
  const bridge = native();
  const api = windows ? windowsLocalState(bridge) : bridge;
  const { localStateDirectory, rollbackLocalStateDirectory, writeLocalStateFile,
    openLocalStateFile, writeNewFileOpenat: writeNewFile } = api;
  const streamMethods = windows ? [api.streamLocalStateFile] : [bridge.beginLocalStateFile, bridge.finishLocalStateFile];
  if (![localStateDirectory, rollbackLocalStateDirectory, writeLocalStateFile, openLocalStateFile, writeNewFile, ...streamMethods]
    .every(fn => typeof fn === "function")) {
    throw Object.assign(new Error("Local file protection is unavailable."), {
      code: "LOCAL_STATE_NATIVE_UNAVAILABLE", status: 409, statusCode: 409
    });
  }
  if (windows) deletion = api.deletion;
  return files = Object.freeze({ localStateDirectory, rollbackLocalStateDirectory,
    writeLocalStateFile, openLocalStateFile, writeNewFile,
    async streamLocalStateFile(root, path, receipt, fill) {
      if (windows) return api.streamLocalStateFile(root, path, receipt, fill);
      const temporary = ".corptie-write-" + randomUUID();
      const file = bridge.beginLocalStateFile(root, path, temporary, receipt);
      let publish = false;
      try {
        const result = await fill(file.fd);
        publish = true;
        return result;
      } finally {
        bridge.finishLocalStateFile(root, path, temporary, receipt, file, publish);
      }
    }
  });
}

// An ordinary Windows desktop user can link regular files on the same
// volume without Developer Mode or SeCreateSymbolicLinkPrivilege.
export async function isManagedFileLink(source, destination, relativeTarget) {
  const info = await lstat(destination, { bigint: true });
  if (info.isSymbolicLink()) return await readlink(destination) === relativeTarget;
  if (!windows || !info.isFile()) return false;
  const original = await stat(source, { bigint: true });
  return info.dev === original.dev && info.ino === original.ino;
}

export function linkManagedFile(source, destination, relativeTarget) {
  return windows ? link(source, destination) : symlink(relativeTarget, destination);
}

export function linkConfiguration(source, target) {
  if (!windows) return symlink(source, target);
  return stat(source).then(info => info.isDirectory() ? symlink(source, target, "junction") : link(source, target));
}

export function markExecutable(fd) {
  if (!windows) return chmodDescriptor(fd, 0o500);
}

// Windows inherits the protected directory ACL established by the launcher.
// The native guard rejects reparse points and holds names across I/O.
export function protectDirectory(path) {
  if (windows) return new (native().WindowsPathGuard)(path, true, false);
}

async function checkPrivate(handle, directory, limit) {
  const info = await handle.stat();
  if (!(directory ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size <= limit)
      || (!windows && info.uid !== process.getuid())) {
    throw Object.assign(new Error("Unsafe private file."), { code: "PRIVATE_FILE_UNSAFE" });
  }
  if (!windows) await handle.chmod(directory ? 0o700 : 0o600);
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export async function preparePrivateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (windows) return protectDirectory(path).close();
  const dir = await open(path, directoryFlags);
  try { await checkPrivate(dir, true); } finally { await dir.close(); }
}

export async function readPrivateFile(path, limit) {
  const parent = protectDirectory(dirname(path));
  let file, handle;
  try {
    if (windows) {
      await lstat(path);
      file = new (native().WindowsPathGuard)(path, false, false);
    }
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    await checkPrivate(handle, false, limit);
    return await handle.readFile();
  } finally {
    file?.close();
    parent?.close();
    await handle?.close();
  }
}

export async function replacePrivateFile(path, bytes) {
  const directory = dirname(path);
  const parent = protectDirectory(directory);
  const temporary = join(directory, ".private-" + randomUUID() + ".tmp");
  let handle, created = false;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, path);
    created = false;
    if (!windows) {
      const dir = await open(directory, directoryFlags);
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } finally {
    try {
      await handle?.close();
      if (created) await unlink(temporary).catch(() => {});
    } finally { parent?.close(); }
  }
}

export function safeTreeOperations() {
  if (deletion) return deletion;
  if (windows) {
    safeFiles();
    return deletion;
  }
  const addon = native();
  if (typeof addon.inspectTreeOpenat !== "function" || typeof addon.safeRemoveTreeOpenat !== "function" || typeof addon.safeDeleteTreeOpenat !== "function") {
    throw new Error("Native directory safety API unavailable.");
  }
  return deletion = Object.freeze({
    inspect: (root, relativePath) => addon.inspectTreeOpenat(root, relativePath),
    remove: (root, sourceRelativePath, trashRelativePath, identity) => addon.safeRemoveTreeOpenat(
      root,
      sourceRelativePath,
      trashRelativePath,
      identity.rootDeviceId,
      identity.rootInode,
      identity.targetDeviceId,
      identity.targetInode
    ),
    delete: (root, relativePath, identity) => addon.safeDeleteTreeOpenat(
      root,
      relativePath,
      identity.rootDeviceId,
      identity.rootInode,
      identity.targetDeviceId,
      identity.targetInode
    )
  });
}
