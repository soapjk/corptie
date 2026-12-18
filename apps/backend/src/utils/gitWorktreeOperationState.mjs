import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const operationMarkers = [
  ["am", "rebase-apply/applying"],
  ["rebase", "rebase-merge"],
  ["rebase", "rebase-apply"],
  ["merge", "MERGE_HEAD"],
  ["cherry_pick", "CHERRY_PICK_HEAD"],
  ["revert", "REVERT_HEAD"],
  ["sequencer", "sequencer/todo"],
  ["bisect", "BISECT_START"]
];

// All seven unmerged XY pairs from git status --porcelain=v1.
export function hasUnmergedEntries(statusSummary) {
  return /^(?:DD|AU|UD|UA|DU|AA|UU) /m.test(statusSummary ?? "");
}

// Git temporarily detaches HEAD during bisect and rebase. The original
// branch and any additional refs queued by rebase --update-refs stay in use.
export async function reservedOperationRefs(gitDir) {
  const refs = new Set();
  for (const file of ["BISECT_START", "rebase-merge/head-name", "rebase-apply/head-name", "rebase-merge/update-refs"]) {
    const value = await readFile(resolve(gitDir, file), "utf8").catch(error => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
      throw error;
    });
    for (const line of value.split(/\r?\n/u)) {
      if (line.startsWith("refs/heads/")) refs.add(line);
      else if (line && file === "BISECT_START") refs.add("refs/heads/" + line);
    }
  }
  return refs;
}

// Use the per-worktree Git directory. The common directory would make an
// operation in one linked worktree appear to belong to every branch.
export async function gitWorktreeOperationState(path, { gitOutput, gitDir, statusSummary }) {
  const directory = gitDir ?? (await gitOutput(path, ["rev-parse", "--absolute-git-dir"])).trim();
  for (const [operation, marker] of operationMarkers) {
    try {
      await access(resolve(directory, marker));
      return operation;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    }
  }
  // An empty porcelain result already rules out unmerged index entries for
  // the session detail snapshot. Mutation preflights always probe the index.
  if (statusSummary === "") return null;
  // For example, a conflicting stash application can leave unresolved
  // index entries without creating a merge or rebase marker.
  const unmerged = await gitOutput(path, ["ls-files", "--unmerged"]);
  return unmerged.length ? "unmerged_index" : null;
}
