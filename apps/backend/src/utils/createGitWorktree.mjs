import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withWorktreeOperationLock } from "../runtime/worktreeOperationLock.mjs";

// The executor belongs to the owning runtime (locked Git runner, SSH, or benchmark).
export function worktreeCreateArguments({ targetPath, branch, newBranch, baseRef }) {
  const options = newBranch ? ["-b", newBranch] : branch ? [] : ["--detach"];
  return ["worktree", "add", ...options, "--", targetPath, branch ?? baseRef];
}

export function createGitWorktree(execute, cwd, checkout, onDirectoryReady) {
  return withWorktreeOperationLock(checkout.targetPath, async () => {
    if (await pathOccupied(checkout.targetPath)) {
      throw new Error(`The worktree target path already exists: ${checkout.targetPath}`);
    }
    await mkdir(dirname(checkout.targetPath), { recursive: true });
    const args = worktreeCreateArguments(checkout);
    if (!onDirectoryReady) return execute(cwd, args);

    // Git accepts an existing empty directory. Reserve it under the same lock
    // as worktree add; no polling, second checkout or extra Git command.
    const path = checkout.targetPath;
    await mkdir(path);
    const reserved = await lstat(path, { bigint: true });
    if (!reserved.isDirectory()) throw new Error("Worktree reservation changed before checkout.");
    const sameDirectory = async () => {
      const current = await lstat(path, { bigint: true }).catch(() => null);
      return current?.dev === reserved.dev && current.ino === reserved.ino;
    };
    try {
      onDirectoryReady(await realpath(path));
      const result = await execute(cwd, args);
      if (!await sameDirectory()) throw new Error("Worktree directory changed during checkout.");
      return result;
    } catch (error) {
      // Never remove a replacement directory or anything Git left inside it.
      if (error.outcome !== "unknown" && await sameDirectory()) await rmdir(path).catch(() => {});
      throw error;
    }
  });
}

export function shortWorktreeName(prefix, ...identity) {
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 12);
  return prefix + "-" + digest;
}

async function pathOccupied(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function availableShortWorktreePath(directory, prefix, identity) {
  const name = shortWorktreeName(prefix, identity);
  let candidate = join(directory, name);
  for (let attempt = 2; await pathOccupied(candidate); attempt++) {
    candidate = join(directory, `${name}-${attempt}`);
  }
  return candidate;
}
