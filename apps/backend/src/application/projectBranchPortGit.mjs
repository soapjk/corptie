import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { assertManagedArtifactGitOperation } from "../runtime/artifactManagedGitGate.mjs";
import { stageValidatedIntegrationTree } from "../runtime/integrationStagedTreeValidator.mjs";
import { withGitWriteResources, withWorktreeOperationLock } from "../runtime/worktreeOperationLock.mjs";
import { createGitWorktree } from "../utils/createGitWorktree.mjs";
import { inspectGitWorkspace, listGitWorktrees } from "../utils/gitWorktreeInventory.mjs";
import { gitWorktreeOperationState } from "../utils/gitWorktreeOperationState.mjs";

const run = promisify(execFile);
const environment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C"
};
const execute = (file, args, options) => {
  // The staged-tree validator supplies its own private index. Never inherit a
  // caller's checkout, index, object directory or injected Git configuration.
  const index = options.env !== process.env && options.env?.GIT_INDEX_FILE;
  return run(file, args, { timeout: 30_000, ...options,
    env: index ? { ...environment, GIT_INDEX_FILE: index } : environment });
};
const git = async (path, args) => (await execute("git", ["-C", path, ...args], {
  timeout: 120_000, encoding: "utf8", maxBuffer: 32 * 1024 * 1024
})).stdout;
const scalar = async (path, ...args) => (await git(path, args)).trim();
const fields = raw => raw.split("\0").filter(Boolean);

export const portError = (code, message, statusCode = 409) => Object.assign(new Error(message), { code, statusCode });
export const stalePreview = () => portError("PORT_PREVIEW_STALE", "分支、项目绑定或预览内容已变化，请重新预览。");
const retained = () => portError("PORT_WORKTREE_RETAINED", "无法安全清理隔离工作树，请在仓库工作树列表中检查。");

// Only accept the actual checkout of a local branch. Never pass client branch
// names to Git as revisions, or infer a Task owner from a branch name prefix.
export async function inspectPortBranches(repositoryId, source, target, sourceBranch) {
  const inventory = await listGitWorktrees(target.path, { execFile: execute });
  async function checkout(branch, expected) {
    const matches = inventory.filter(row => row.branchRef === "refs/heads/" + branch);
    const row = matches[0];
    if (matches.length !== 1 || !row.headOid || row.isPrunable || row.isBare || row.isLocked) {
      throw portError("PORT_BRANCH_UNAVAILABLE", "分支需要有唯一且可用的本地工作树。");
    }
    const identity = await inspectGitWorkspace(row.path, { execFile: execute });
    if (identity.repositoryId !== repositoryId || identity.canonicalPath !== await realpath(row.path)
        || (expected && (identity.worktreeId !== expected.worktreeId
          || identity.canonicalPath !== await realpath(expected.path)))) throw stalePreview();
    return { worktreeId: identity.worktreeId, path: identity.canonicalPath, gitDir: identity.gitDirCanonicalPath,
      commonDir: identity.commonGitDirCanonicalPath, branchRef: row.branchRef, headOid: row.headOid };
  }
  const [maintenance, destination] = await Promise.all([
    checkout(source.branchName, source), checkout(target.branchName, target)
  ]);
  const origin = sourceBranch === source.branchName ? maintenance : await checkout(sourceBranch);
  return { source: origin, target: destination };
}

async function assertAvailable(tree) {
  const [ref, head, operation] = await Promise.all([
    scalar(tree.path, "symbolic-ref", "--quiet", "HEAD"), scalar(tree.path, "rev-parse", "--verify", "HEAD"),
    gitWorktreeOperationState(tree.path, { gitDir: tree.gitDir, gitOutput: git })
  ]);
  if (ref !== tree.branchRef || head !== tree.headOid) throw stalePreview();
  if (operation) throw portError("GIT_OPERATION_IN_PROGRESS", "请先处理工作树中未完成的 Git 操作。");
}

export async function assertPortReady({ source, target }) {
  for (const path of [target.path, target.gitDir, target.commonDir]) {
    await access(path, constants.W_OK).catch(() => { throw portError("PORT_TARGET_READ_ONLY", "目标工作树不可写。", 403); });
  }
  for (const path of [join(target.gitDir, "index.lock"), join(target.gitDir, "HEAD.lock"),
    join(target.commonDir, target.branchRef + ".lock")]) {
    try { await lstat(path); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw portError("WORKTREE_LOCKED", "目标分支有其他 Git 写入正在进行。");
  }
  const status = await git(target.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none"]);
  await Promise.all([assertAvailable(source), assertAvailable(target)]);
  if (status) {
    throw portError("PORT_TARGET_DIRTY", "目标工作树有未提交的内容，请先处理后重试。");
  }
}

export async function portCommits({ source, target }, { mode, commits }) {
  // There is no mainline choice in this API, so merge commits cannot be picked.
  const raw = await git(target.path, ["-c", "log.showSignature=false", "log", "--reverse", "--topo-order", "--no-decorate",
    "--format=%H%x00%s", "-z", ...(mode === "cherry-pick" ? ["--no-merges"] : []),
    target.headOid + ".." + source.headOid, "--"]);
  const values = raw.split("\0");
  const candidates = new Map();
  for (let i = 0; i + 1 < values.length; i += 2) {
    candidates.set(values[i], { oid: values[i], subject: values[i + 1] });
  }
  if (!commits.length) return [...candidates.values()];
  return commits.map(oid => {
    if (!candidates.has(oid)) throw portError("PORT_COMMIT_INVALID", "请选择来源分支中尚未进入目标分支的普通提交。", 400);
    return candidates.get(oid);
  });
}

const verifyPromotion = (store, target) => fixed =>
  store.artifactVerifyRepositoryPromotion?.({ ...fixed, repositoryPath: target.path }) ?? false;

// Reconstruct conflicts from immutable Git objects on continue. The client can
// select only a side from a reviewed index, never supply a path or a blob.
async function resolveConflicts(path, scope, oid, remaining) {
  const index = fields(await git(path, ["ls-files", "-u", "-z"]));
  const entries = new Map();
  for (const entry of index) {
    const tab = entry.indexOf("\t");
    const file = entry.slice(tab + 1);
    const [mode, blob, stage] = entry.slice(0, tab).split(" ");
    if (tab < 0 || !["100644","100755"].includes(mode) || file.includes("\uFFFD")) return false;
    if (!entries.has(file)) entries.set(file, {});
    entries.get(file)[stage] = { mode, blob };
  }
  if (!entries.size) return false;
  const unresolved = [];
  const decisions = [];
  for (const [file, stages] of entries) {
    const key = createHash("sha256").update(JSON.stringify([scope,oid,file,stages])).digest("hex");
    const side = remaining.get(key);
    if (!side) {
      unresolved.push({ key, file, step:oid, sourceDeleted:!stages[3], targetDeleted:!stages[2] });
    } else {
      remaining.delete(key);
      decisions.push({file,side,keep:!!stages[side === "source" ? 3 : 2]});
    }
  }
  if (unresolved.length) {
    if (remaining.size) throw stalePreview();
    throw Object.assign(portError("PORT_RESOLUTION_REQUIRED","请逐项选择要保留的版本。"), { conflicts: unresolved });
  }
  for (const {file,side,keep} of decisions) {
    if (keep) {
      await git(path, ["--literal-pathspecs", "checkout", side === "source" ? "--theirs" : "--ours", "--", file]);
      await git(path, ["--literal-pathspecs","add","--",file]);
    } else {
      await git(path, ["--literal-pathspecs","rm","-f","--",file]);
    }
  }
  return true;
}

async function applyStep(path, merge, oid, scope, remaining) {
  const args = merge
    ? ["merge", "--no-ff", "--no-squash", "--no-autostash", "--no-commit", "--no-edit", oid]
    : ["cherry-pick", "--no-commit", oid];
  try {
    // Avoid reading or updating the user's shared conflict resolution cache.
    await git(path, ["-c", "rerere.enabled=false", ...args]);
  } catch (error) {
    if (error.killed || error.signal) throw error;
    const conflicts = fields(await git(path, ["diff", "--name-only", "--diff-filter=U", "-z"]));
    if (!conflicts.length) throw error;
    if (remaining && await resolveConflicts(path, scope, oid, remaining)) return scalar(path, "write-tree");
    throw portError(merge ? "MERGE_CONFLICT" : "CHERRY_PICK_CONFLICT",
      "跨版本变更存在冲突，目标分支未更新。冲突文件包括 " + conflicts.slice(0, 5).join("、"));
  }
  return scalar(path, "write-tree");
}

async function assertDetached(target, path, head) {
  const tree = (await listGitWorktrees(target.path, { execFile: execute })).find(row => row.path === path);
  if (!tree?.isDetached || tree.isLocked || tree.headOid !== head) throw retained();
  const identity = await inspectGitWorkspace(path, { execFile: execute });
  if (identity.canonicalPath !== path || identity.isMain || identity.commonGitDirCanonicalPath !== target.commonDir
      || await scalar(path, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD") throw retained();
}

async function commitStep(store, target, path, parent, step, expectedTree, merge, message) {
  // Check the real candidate index against the previous commit, using the
  // destination's promotion evidence. Never stage anything from a user checkout.
  await stageValidatedIntegrationTree({ cwd: path, verifyPromotion: verifyPromotion(store, target), execFile: execute });
  if (await scalar(path, "write-tree") !== expectedTree) throw stalePreview();
  await assertDetached(target, path, parent);
  await git(path, merge ? ["commit", "-m", message] : ["commit", "-C", step]);
  const [head, tree, ...parents] = (await scalar(path, "-c", "log.showSignature=false", "log", "-1",
    "--no-decorate", "--format=%H %T %P")).split(" ");
  if (tree !== expectedTree || parents[0] !== parent || parents.length !== (merge ? 2 : 1)
      || (merge && parents[1] !== step)) throw stalePreview();
  return head;
}

export async function preparePort(store, scope, input, reviewedTrees = null) {
  const { repositoryId, source, target } = scope;
  const merge = input.mode === "merge";
  const steps = merge ? [source.headOid] : input.commits;
  const root = await realpath(await mkdtemp(join(tmpdir(), "corptie-port-")));
  const path = join(root, "worktree");
  const metadata = operation => withGitWriteResources(repositoryId, path, null, operation);
  return withWorktreeOperationLock(path, async () => {
    let head = target.headOid;
    let expectedTree = head;
    let uncertain = false;
    const trees = [], applied = [];
    const remaining = input.resolutions && new Map(input.resolutions.map(item => [item.key,item.side]));
    try {
      await metadata(() => createGitWorktree(git, target.path, { targetPath: path, baseRef: head }));
      await assertDetached(target, path, head);
      if (await git(path, ["status", "--porcelain=v1", "-z"])) throw stalePreview();
      expectedTree = await scalar(path, "rev-parse", "HEAD^{tree}");
      for (const step of steps) {
        // -n accumulates each pick on the previous index during preview. No
        // commit hooks run until the user submits this exact ordered selection.
        const tree = await applyStep(path, merge, step, scope, remaining);
        if (!merge && tree === expectedTree)
          throw portError("PORT_EMPTY_PICK", "所选提交没有产生新变更，请调整选择后重新预览。");
        expectedTree = tree;
        if (reviewedTrees) {
          if (tree !== reviewedTrees[trees.length]) throw stalePreview();
          head = await commitStep(store, target, path, head, step, tree, merge,
            "Merge " + input.sourceBranch + " into " + input.targetBranch);
          applied.push({source:step,result:head});
        }
        trees.push(tree);
      }
      if (remaining?.size) throw stalePreview();
      const files = reviewedTrees ? [] : fields(await git(path, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z",
        target.headOid, expectedTree, "--"]));
      let patch;
      if (!reviewedTrees && remaining) {
        // Bound the diff payload on mobile. Always provide the full file list.
        try {
          const output = await execute("git", ["-C",path,"diff","--no-color","--no-ext-diff","--no-textconv",
            "--unified=2",target.headOid,expectedTree,"--"],{encoding:"utf8",maxBuffer:98304});
          patch = output.stdout;
        } catch (error) {
          if (error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
          patch = "差异过大，请在本地核对文件。";
        }
      }
      return { trees, files, head, applied, patch };
    } catch (error) {
      // A hook spawned by an interrupted command may still be writing here.
      uncertain = Boolean(error.killed || error.signal);
      if (uncertain) throw retained();
      if (["MERGE_CONFLICT", "CHERRY_PICK_CONFLICT", "PORT_RESOLUTION_REQUIRED"].includes(error.code) ||
          (error.code === "PORT_PREVIEW_STALE" && (await git(path, ["ls-files","-u","-z"])))) expectedTree = null;
      throw error;
    } finally {
      if (!uncertain) await metadata(() => cleanupPortTree(target, root, path, head, expectedTree));
    }
  });
}

async function cleanupPortTree(target, root, path, expectedHead, expectedTree) {
  // Only discard this call's detached checkout and its own staged/conflict
  // state. Preserve unexpected user/hook files (including ignored files).
  try {
    const marker = await lstat(join(path, ".git")).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (marker) {
      await assertDetached(target, path, expectedHead);
      if (!marker.isFile() || await git(path, ["ls-files", "--others", "--directory", "-z"])) throw retained();
      if (expectedTree) {
        await git(path, ["diff", "--cached", "--quiet", "--no-ext-diff", expectedTree, "--"]);
        await git(path, ["diff", "--quiet", "--no-ext-diff", "--"]);
      }
      await git(target.path, ["worktree", "remove", "--force", "--", path]);
    } else await rmdir(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(root);
  } catch {
    throw retained();
  }
}

export async function publishPort(store, target, head, revalidate) {
  const args = ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-squash", head];
  await assertManagedArtifactGitOperation(target.path, args, { verifyPromotion: verifyPromotion(store, target) });
  await revalidate();
  try {
    await git(target.path, args);
  } catch (error) {
    if (!error.signal && !error.killed) await restoreRejectedCheckout(target, head);
    throw portError("PORT_UPDATE_FAILED", "目标分支更新未确认，请检查工作树后使用相同请求重试。");
  }
  if (await scalar(target.path, "rev-parse", "--verify", "HEAD") !== head) throw stalePreview();
}

// A reference-transaction hook can reject a fast-forward after Git has
// installed its index and files. Undo only that exact checkout, using a
// two-tree update that refuses intervening local edits. Never reset a user ref.
async function restoreRejectedCheckout(target, head) {
  try {
    await assertAvailable(target);
    await git(target.path, ["diff", "--cached", "--quiet", "--no-ext-diff", head, "--"]);
    await git(target.path, ["diff", "--quiet", "--no-ext-diff", "--"]);
    await git(target.path, ["read-tree", "-m", "-u", head, target.headOid]);
  } catch {
    // A different HEAD, index, operation or local edit belongs to the user.
    // Keep the prepared receipt so a retry can establish the actual outcome.
  }
}

export async function includesPortResult(target, head) {
  if (target.headOid === head) return true;
  try { await git(target.path, ["merge-base", "--is-ancestor", head, target.headOid]); return true; }
  catch (error) { if (error.code === 1) return false; throw error; }
}
