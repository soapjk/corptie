import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, parse, relative, sep } from "node:path";
import { isWindowsLocalPath } from "../utils/workspacePaths.mjs";

function fail(code = "LOCAL_STATE_PATH_UNSAFE") {
  throw Object.assign(new Error(code + ": Windows local state is unsafe."), { code });
}

function stat(path) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function identity(info, prefix, device, inode) {
  if (device != null && (String(info.dev) !== device || String(info.ino) !== inode)) fail("LOCAL_STATE_PATH_CHANGED");
  return { [prefix + "Device"]: String(info.dev), [prefix + "Inode"]: String(info.ino) };
}

function inspectIgnore(path, info) {
  if (info.nlink !== 1n || info.size < 1n || info.size > 65536n) fail();
  const bytes = readFileSync(path);
  if (bytes.includes(0)) fail();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

// Keep file identities in Node's stat namespace, identical to the Git and
// startup receipts. Native guards keep the checked objects at those names.
export function windowsLocalState(native) {
  function guarded(root, operation) {
    if (!isWindowsLocalPath(root)) fail();
    const guards = [];
    function pin(path, directory, removable = false, treeEntry = false) {
      let guard;
      try { guard = new native.WindowsPathGuard(path, directory, removable); }
      catch { fail(); }
      guards.push(guard);
      const info = stat(path);
      if (treeEntry && info?.isFile() && info.nlink !== 1n) fail("RUN_HARDLINK_FORBIDDEN");
      if (!info || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) fail();
      return { guard, info };
    }
    function release() {
      for (let i = guards.length - 1; i >= 0; --i) guards[i].close();
    }
    let result;
    try {
      let ancestor = parse(root).root;
      let pinned = pin(ancestor, true);
      for (const part of relative(ancestor, root).split(sep).filter(Boolean)) {
        ancestor = join(ancestor, part);
        pinned = pin(ancestor, true);
      }
      result = operation(pin, pinned.info, () => guards.pop().close());
      return result instanceof Promise ? result.finally(release) : result;
    } finally {
      if (!(result instanceof Promise)) release();
    }
  }

  function publish(path, content) {
    native.windowsPublishFile(join(dirname(path), ".new-" + randomUUID()), path, content);
  }

  function localStateDirectory(root, create, dev, ino, dirDev, dirIno, adopt) {
    const result = { exists: false, ignoreExists: false, createdDirectory: false, createdIgnore: false,
      retained: false, errorCode: "", ignoreText: "" };
    try {
      guarded(root, (pin, info) => {
        Object.assign(result, identity(info, "root", dev, ino));
        const directory = join(root, ".corptie");
        if (!stat(directory)) {
          if (dirDev != null) fail("LOCAL_STATE_PATH_CHANGED");
          if (!create) return;
          try { mkdirSync(directory); result.createdDirectory = true; }
          catch (error) { if (error.code !== "EEXIST") throw error; }
        }
        Object.assign(result, identity(pin(directory, true).info, "directory", dirDev, dirIno), { exists: true });
        const ignore = join(directory, ".gitignore");
        if (!stat(ignore)) {
          if (!create) return;
          if (!adopt && readdirSync(directory).length) fail("LOCAL_STATE_EXISTING_CONTENT");
          try { publish(ignore, Buffer.from("*\n")); result.createdIgnore = true; }
          catch (error) { if (!error.message.startsWith("ARTIFACT_DESTINATION_EXISTS:")) throw error; }
        }
        const file = pin(ignore, false).info;
        Object.assign(result, identity(file, "ignore"), { ignoreExists: true, ignoreText: inspectIgnore(ignore, file) });
      });
    } catch (error) {
      result.errorCode = error.code?.startsWith("LOCAL_STATE_") ? error.code : "LOCAL_STATE_PATH_UNSAFE";
    }
    return result;
  }

  function bound(root, receipt, cleanup, operation) {
    return guarded(root, (pin, info) => {
      identity(info, "root", receipt.rootDevice, receipt.rootInode);
      const directory = join(root, ".corptie");
      const dir = pin(directory, true, cleanup && receipt.createdDirectory);
      identity(dir.info, "directory", receipt.directoryDevice, receipt.directoryInode);
      let ignore;
      if (!cleanup || receipt.createdIgnore) {
        const path = join(directory, ".gitignore");
        ignore = pin(path, false, cleanup);
        identity(ignore.info, "ignore", receipt.ignoreDevice, receipt.ignoreInode);
        if (inspectIgnore(path, ignore.info) !== receipt.ignoreText) fail("LOCAL_STATE_PATH_CHANGED");
      }
      return operation(directory, pin, dir.guard, ignore?.guard);
    });
  }

  function target(directory, path, pin, write) {
    const parts = path.split("/");
    if (!isWindowsLocalPath(directory + "/" + path) || path.includes("\\") ||
        parts.some(part => !part || /^\.git(?:ignore)?$/i.test(part))) fail("LOCAL_STATE_PATH_INVALID");
    const name = parts.pop();
    for (const part of parts) {
      directory = join(directory, part);
      if (write && !stat(directory)) {
        try { mkdirSync(directory); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      pin(directory, true);
    }
    return join(directory, name);
  }

  // Keep every ancestor pinned until its last child has been processed.
  // Live handles are bounded by depth, including for very wide trees.
  function tree(root, source, trash, expected, deleting) {
    return guarded(root, (pin, base, release) => {
      function leaf(relativePath) {
        if (typeof relativePath !== "string" || !relativePath ||
            !isWindowsLocalPath(root.replace(/[\\/]$/, "") + "\\" + relativePath) ||
            relativePath.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
          fail("RUN_PATH_OUT_OF_BOUNDS");
        }
        const parts = relativePath.split(/[\\/]/);
        const name = parts.pop();
        let path = root;
        for (const part of parts) {
          path = join(path, part);
          if (pin(path, true).info.dev !== base.dev) fail("RUN_MOUNT_CROSSING");
        }
        return join(path, name);
      }
      let path = leaf(source);
      const target = pin(path, true, deleting);
      if (target.info.dev !== base.dev) fail("RUN_MOUNT_CROSSING");
      const proof = { rootDeviceId: String(base.dev), rootInode: String(base.ino),
        targetDeviceId: String(target.info.dev), targetInode: String(target.info.ino) };
      if (deleting && Object.keys(proof).some(k => proof[k] !== expected?.[k])) fail("RUN_IDENTITY_CHANGED");
      if (trash !== null) {
        const destination = leaf(trash);
        target.guard.moveTo(destination);
        path = destination;
      }
      const result = { ...proof, files: 1, bytes: Number(target.info.size), proofMechanism: "windows-handle-no-reparse" };
      function visit(parent, remove) {
        for (const entry of readdirSync(parent, { withFileTypes: true })) {
          const child = join(parent, entry.name);
          if (entry.isSymbolicLink()) fail("RUN_SYMLINK_FORBIDDEN");
          if (!isWindowsLocalPath(child) || (!entry.isDirectory() && !entry.isFile())) fail("RUN_PATH_OUT_OF_BOUNDS");
          const { guard, info } = pin(child, entry.isDirectory(), remove, true);
          try {
            if (info.dev !== base.dev) fail("RUN_MOUNT_CROSSING");
            if (!remove) { result.files++; result.bytes += Number(info.size); }
            if (info.isDirectory()) visit(child, remove);
            if (remove) guard.remove();
          } finally { release(); }
        }
      }
      // Match the POSIX contract: inspect the complete tree before removing
      // anything, then guard each name again while performing the deletion.
      visit(path, false);
      if (deleting) { visit(path, true); target.guard.remove(); }
      return result;
    });
  }

  return {
    localStateDirectory,
    deletion: Object.freeze({
      inspect: (root, source) => tree(root, source, null, null, false),
      remove(root, source, trash, expected) {
        if (!trash) fail("RUN_PATH_OUT_OF_BOUNDS");
        return tree(root, source, trash, expected, true);
      },
      delete: (root, source, expected) => tree(root, source, null, expected, true)
    }),
    rollbackLocalStateDirectory(root, receipt) {
      if (!receipt.createdDirectory && !receipt.createdIgnore) return { retained: false };
      if (!receipt.directoryInode || receipt.createdIgnore && !receipt.ignoreInode) return { retained: true };
      return bound(root, receipt, true, (directory, pin, dir, ignore) => {
        if (readdirSync(directory).some(name => !ignore || name !== ".gitignore")) return { retained: true };
        ignore?.remove();
        if (receipt.createdDirectory) dir.remove();
        return { retained: false };
      });
    },
    writeLocalStateFile(root, path, content, receipt) {
      try { return bound(root, receipt, false, (dir, pin) => publish(target(dir, path, pin, true), content)); }
      catch (error) {
        if (error.code?.startsWith("LOCAL_STATE_")) fail("ARTIFACT_PATH_UNSAFE");
        throw error;
      }
    },
    streamLocalStateFile(root, path, receipt, fill) {
      return bound(root, receipt, false, async (dir, pin) => {
        const destination = target(dir, path, pin, true);
        if (stat(destination)) fail("ARTIFACT_DESTINATION_EXISTS");
        const temporary = join(dirname(destination), ".new-" + randomUUID());
        const fd = openSync(temporary, "wx", 0o600);
        let original, publish = false;
        try {
          original = fstatSync(fd, { bigint: true });
          const result = await fill(fd);
          publish = true;
          return result;
        } finally {
          closeSync(fd);
          const { guard, info } = pin(temporary, false, true);
          if (info.dev !== original?.dev || info.ino !== original.ino) fail("ARTIFACT_PATH_UNSAFE");
          if (!publish) guard.remove();
          else {
            try { guard.moveTo(destination); }
            catch (error) {
              guard.remove();
              if (stat(destination)) fail("ARTIFACT_DESTINATION_EXISTS");
              throw error;
            }
          }
        }
      });
    },
    openLocalStateFile(root, path, receipt) {
      return bound(root, receipt, false, (dir, pin) => {
        try {
          const file = target(dir, path, pin, false);
          pin(file, false);
          return openSync(file, "r");
        } catch { fail("LOCAL_STATE_FILE_UNSAFE"); }
      });
    },
    writeNewFileOpenat(root, path, content) {
      return guarded(root, pin => publish(target(root, path, pin, true), content));
    }
  };
}
