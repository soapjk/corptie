import { lstat, realpath } from "node:fs/promises";
import { inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { withGitWriteResources, withWorktreeOperationLock } from "./worktreeOperationLock.mjs";

function blocked(message) {
  throw Object.assign(new Error(message), { code: "INTEGRATION_RECOVERY_BLOCKED", statusCode: 409 });
}

// Reconcile only the exact git merge --no-commit issued for this reviewed step.
// A matching HEAD alone cannot distinguish untouched files from a partial checkout.
export async function reconcileIntegrationMergeEffect(manager, input) {
  const { repositoryId, mainPath, branchName, sourceHead, expectedMainHead, jobId, targetWorktreeId } = input;
  const branch = `refs/heads/${branchName}`;
  return withWorktreeOperationLock(mainPath, () => withGitWriteResources(repositoryId, mainPath, branch, async () => {
    const identity = await inspectGitWorkspace(mainPath);
    if (identity.repositoryId !== repositoryId || identity.worktreeId !== targetWorktreeId
        || identity.canonicalPath !== await realpath(mainPath)
        || (await manager.gitOutput(mainPath, ["symbolic-ref", "HEAD"])).trim() !== branch) {
      blocked("The interrupted merge Worktree or branch changed. Restore the reviewed target before retrying.");
    }
    // A child of the previous backend may still be running a Git hook.
    const processes = await manager.execFile("ps", ["-axww", "-o", "command="], {
      encoding: "utf8", maxBuffer: 8 * 1024 * 1024
    });
    const commands = ["merge --no-commit --no-ff " + sourceHead, "commit --no-edit"]
      .map(args => `git -C ${mainPath} ${args}`);
    if (processes.stdout.split("\n").some(line =>
      commands.some(command => line.trim() === command || line.trim().endsWith("/" + command)))) {
      blocked("Git is still executing the merge on this target.");
    }
    for (const name of ["index.lock", "HEAD.lock", `${branch}.lock`]) {
      const path = (await manager.gitOutput(mainPath, ["rev-parse", "--path-format=absolute", "--git-path", name])).trim();
      try { await lstat(path); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      blocked(`Git still holds ${name} in the target. Wait for its writer before retrying.`);
    }
    const head = (await manager.gitOutput(mainPath, ["rev-parse", "HEAD"])).trim();
    const operation = await manager.integrationOperationState(mainPath);
    const status = (await manager.gitOutput(mainPath, ["status", "--porcelain=v1", "--untracked-files=all"])).trim();
    const stashes = await manager.gitSucceeds(mainPath, ["show-ref", "--verify", "--quiet", "refs/stash"])
      ? await manager.gitOutput(mainPath, ["log", "-g", "--format=%gs", "refs/stash"]) : "";
    if (stashes.split("\n").some(subject => subject.endsWith(`: corptie-integration-${jobId}`))) {
      blocked("The job still has preserved local changes in stash. Review them before continuing this merge.");
    }
    let evidence;
    if (!operation && !status && head !== expectedMainHead) {
      if (await manager.gitSucceeds(mainPath, ["merge-base", "--is-ancestor", sourceHead, head])
          && await manager.gitSucceeds(mainPath, ["merge-base", "--is-ancestor", expectedMainHead, head])) {
        evidence = "merge_commit";
      }
    } else if (operation === "merge" && head === expectedMainHead
        && (await manager.gitOutput(mainPath, ["rev-parse", "MERGE_HEAD"])).trim() === sourceHead) {
      const unmerged = await manager.gitOutput(mainPath, ["ls-files", "--unmerged"]);
      if (unmerged.trim()) evidence = "conflict";
      else if (await matchesRecoveredMergeIndex(manager, mainPath, expectedMainHead, sourceHead)) evidence = "merge_index";
    } else if (!operation && !status && head === expectedMainHead) {
      evidence = "clean_baseline";
    }
    if (!evidence) blocked(`Cannot safely continue the interrupted merge in ${mainPath}. Expected HEAD: ${expectedMainHead}. Current HEAD: ${head}.\n${status || operation || "The previous index and working tree could not be verified."}`);
    return evidence;
  }));
}

export async function matchesRecoveredMergeIndex(manager, path, expectedMainHead, sourceHead) {
  if (!await manager.gitSucceeds(path, ["diff", "--quiet"])) return false;
  let tree = await manager.gitOptionalOutput(path, ["rev-parse", "--verify", "AUTO_MERGE^{tree}"]);
  if (!tree) {
    if (await manager.gitOptionalOutput(path, ["config", "--get-regexp", "^merge\\..*\\.driver$"])) return false;
    tree = await manager.gitOptionalOutput(path, ["merge-tree", "--write-tree", expectedMainHead, sourceHead]);
  }
  return /^[a-f0-9]{40,64}$/.test(tree ?? "") && await manager.gitSucceeds(path, ["diff", "--cached", "--quiet", tree]);
}
