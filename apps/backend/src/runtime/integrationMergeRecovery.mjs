import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { withGitWriteResources, withWorktreeOperationLock } from "./worktreeOperationLock.mjs";

function blocked(message) {
  throw Object.assign(new Error(message), { code: "INTEGRATION_RECOVERY_BLOCKED", statusCode: 409 });
}

// Reconcile only the exact git merge --no-commit issued for this reviewed step.
// A matching HEAD alone cannot distinguish untouched files from a partial checkout.
export async function reconcileIntegrationMergeEffect(manager, input) {
  const { effect, repositoryId, mainPath, branchName, sourceHead, expectedMainHead, jobId } = input;
  const branch = `refs/heads/${branchName}`;
  const isMerge = JSON.stringify(effect.args) === JSON.stringify(["merge", "--no-commit", "--no-ff", sourceHead]);
  const isCommit = JSON.stringify(effect.args) === JSON.stringify(["commit", "--no-edit"]);
  if (effect.scope?.repositoryId !== repositoryId || resolve(effect.scope.path) !== resolve(mainPath)
      || effect.expectedHead !== expectedMainHead || effect.localBranch !== branch
      || (effect.mergeCheckpoint && effect.mergeCheckpoint.jobId !== jobId)
      || (!isMerge && !isCommit)) {
    blocked("An unfinished Git command does not match this merge step. Inspect its Worktree and recorded command.");
  }
  return withWorktreeOperationLock(mainPath, () => withGitWriteResources(repositoryId, mainPath, branch, async () => {
    const liveEffect = await manager.store.readGitWorkspaceEffect(effect.effectId);
    if (liveEffect.status === "published") {
      if (liveEffect.result?.mergeEvidence) return liveEffect.result.mergeEvidence;
      blocked("Another executor settled the interrupted operation. Reload its current result.");
    }
    const identity = await inspectGitWorkspace(mainPath);
    if (identity.repositoryId !== repositoryId || identity.worktreeId !== effect.scope.worktreeId
        || identity.canonicalPath !== await realpath(mainPath)
        || (await manager.gitOutput(mainPath, ["symbolic-ref", "HEAD"])).trim() !== branch) {
      blocked("The interrupted merge Worktree or branch changed. Restore the reviewed target before retrying.");
    }
    if (effect.mergeCheckpoint?.ownerPid && effect.mergeCheckpoint.ownerPid !== process.pid) {
      try { process.kill(effect.mergeCheckpoint.ownerPid, 0); }
      catch (error) { if (error.code === "ESRCH") return inspectAfterOwnerExit(); throw error; }
      blocked("Another backend still owns this merge. Wait for its result before retrying.");
    }
    return inspectAfterOwnerExit();

    async function inspectAfterOwnerExit() {
      // A Git child can outlive its backend. Match the argv used by executeClaimedGit;
      // check the process table on recovery only, never on the normal merge path.
      const processes = await manager.execFile("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
      const command = `git -C ${mainPath} ${effect.args.join(" ")}`;
      if (processes.stdout.split("\n").some(line => line.trim() === command || line.trim().endsWith(`/${command}`))) {
        blocked("The Git merge process is still running for this target.");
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
        const parents = (await manager.gitOutput(mainPath, ["show", "-s", "--format=%P", head])).trim();
        if (parents === `${expectedMainHead} ${sourceHead}`) evidence = "merge_commit";
      } else if (operation === "merge" && head === expectedMainHead
          && (await manager.gitOutput(mainPath, ["rev-parse", "MERGE_HEAD"])).trim() === sourceHead) {
        const unmerged = await manager.gitOutput(mainPath, ["ls-files", "--unmerged"]);
        if (unmerged.trim() && isMerge) evidence = "conflict";
        else if (!unmerged.trim()) {
          if (await matchesRecoveredMergeIndex(manager, mainPath, expectedMainHead, sourceHead)) evidence = "merge_index";
        }
      } else if (isMerge && !operation && !status && head === expectedMainHead && effect.mergeCheckpoint?.cleanBefore === true) {
        evidence = "clean_baseline";
      }
      if (!evidence) blocked(`Cannot safely continue the interrupted merge in ${mainPath}. Expected HEAD: ${expectedMainHead}. Current HEAD: ${head}.\n${status || operation || "The previous index and working tree could not be verified."}`);
      const receipt = await manager.store.settleGitWorkspaceEffect(effect, {
        outcome: evidence === "clean_baseline" || evidence === "conflict" || isCommit && evidence === "merge_index" ? "rejected" : "completed",
        observedHead: head, result: { mergeEvidence: evidence, mergeJobId: jobId }
      });
      if (receipt.outcome === "unknown") blocked("The target identity changed during merge recovery.");
      return evidence;
    }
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
