import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withWorktreeOperationLock } from "../runtime/worktreeOperationLock.mjs";

// The executor belongs to the owning runtime (locked Git runner, SSH, or benchmark).
export function worktreeCreateArguments({ targetPath, branch, newBranch, baseRef }) {
  const options = newBranch ? ["-b", newBranch] : branch ? [] : ["--detach"];
  return ["worktree", "add", ...options, "--", targetPath, branch ?? baseRef];
}

export function createGitWorktree(execute, cwd, checkout) {
  return withWorktreeOperationLock(checkout.targetPath, async () => {
    if (await pathOccupied(checkout.targetPath)) {
      throw new Error(`The worktree target path already exists: ${checkout.targetPath}`);
    }
    await mkdir(dirname(checkout.targetPath), { recursive: true });
    return execute(cwd, worktreeCreateArguments(checkout));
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
