import { createHash } from "node:crypto";
import { copyFile, lstat, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const error = message => Object.assign(new Error(message), { code: "ROLLBACK_CHECKPOINT_CHANGED" });

function checkpointRef(jobId, worktreeId) {
  const digest = createHash("sha256").update(JSON.stringify([jobId, worktreeId])).digest("hex");
  return `refs/corptie/rollback/${digest}`;
}

// A private index preserves partially staged files: its first tree represents
// the index, and its second includes unstaged changes and visible untracked files.
async function localTrees(manager, path, expectedTree) {
  const indexPath = (await manager.gitOutput(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
  const directory = await mkdtemp(join(tmpdir(), "corptie-rollback-"));
  const temp = join(directory, "index");
  const git = async args => (await manager.execFile("git", ["-C", path, ...args], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_INDEX_FILE: temp, GIT_LITERAL_PATHSPECS: "1" }
  })).stdout;
  try {
    await copyFile(indexPath, temp);
    const indexTree = (await git(["write-tree"])).trim();
    if (!expectedTree) {
      await git(["add", "--all", "--", "."]);
      const links = (await git(["diff", "--cached", "--raw", "--no-renames", "-z", "HEAD"]))
        .split("\0").filter((_, position) => position % 2 === 0);
      if (links.some(entry => /^:(?:160000 |[0-7]+ 160000 )/.test(entry))
        || (await git(["status", "--porcelain=v2", "--ignore-submodules=none"])).split("\n")
          .some(line => /^1 \S+ S[^ ]*[MU]/.test(line))) {
        throw error("Preserve changes in nested Git repositories before starting the merge.");
      }
    } else {
      // Unrelated untracked files created later stay in place. Compare only
      // tracked paths and the untracked paths that belonged to the checkpoint.
      const expected = new Set((await git(["ls-tree", "-rz", "--name-only", expectedTree])).split("\0"));
      await git(["add", "--update", "--", "."]);
      const paths = (await git(["ls-files", "--others", "-z"])).split("\0").filter(name => name && expected.has(name));
      if (paths.length) {
        const list = join(directory, "paths");
        await writeFile(list, paths.join("\0") + "\0");
        await git(["add", "--force", "--pathspec-from-file=" + list, "--pathspec-file-nul"]);
      }
    }
    return { indexTree, workingTree: (await git(["write-tree"])).trim() };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function captureIntegrationRollbackCheckpoint(manager, { jobId, worktreeId, path, branchName, expectedHead }) {
  const head = (await manager.gitOutput(path, ["rev-parse", "HEAD"])).trim();
  const branch = (await manager.gitOutput(path, ["symbolic-ref", "--short", "HEAD"])).trim();
  if (head !== expectedHead || branch !== branchName || await manager.integrationOperationState(path)) {
    throw error("The rollback baseline changed before its local changes could be captured.");
  }
  if (!(await manager.gitOutput(path, ["status", "--porcelain=v1"])).trim()) return null;
  const ref = checkpointRef(jobId, worktreeId);
  const existing = (await manager.execFile("git", ["-C", path, "rev-parse", "-q", "--verify", ref], {encoding:"utf8"})
    .catch(e => { if (e.code === 1) return {stdout:""}; throw e; })).stdout.trim();
  const { indexTree, workingTree } = await localTrees(manager, path);
  let oid = existing;
  if (!oid) {
    const commit = async (tree, parents) => (await manager.gitOutput(path, [
      "-c", "commit.gpgsign=false", "commit-tree", tree, ...parents.flatMap(p => ["-p", p]),
      "-m", `Corptie rollback checkpoint ${jobId} ${worktreeId}`
    ])).trim();
    const index = await commit(indexTree, [head]);
    oid = await commit(workingTree, [head, index]);
    await manager.runGit(path, ["update-ref", ref, oid, "0".repeat(oid.length)]);
  }
  const checkpoint = { jobId, worktreeId, ref, oid, head, indexTree, workingTree };
  await verifyCheckpoint(manager, path, checkpoint, head, worktreeId);
  return checkpoint;
}

async function verifyCheckpoint(manager, path, data, baseline, worktreeId) {
  if (data.head !== baseline || data.worktreeId !== worktreeId || data.ref !== checkpointRef(data.jobId, worktreeId)) {
    throw error("The saved local changes do not belong to the reviewed target and baseline.");
  }
  const identities = (await manager.gitOutput(path, ["rev-parse", data.ref, `${data.ref}^1`,
    `${data.ref}^2^{tree}`, `${data.ref}^{tree}`])).trim().split("\n");
  if (JSON.stringify(identities) !== JSON.stringify([data.oid, baseline, data.indexTree, data.workingTree])) {
    throw error("The saved target workspace has changed. No rollback writes were performed.");
  }
}

// Git restore can overwrite an untracked path with a tracked file. Original
// untracked files may still exist; admit those only if mode and content match.
export async function inspectCheckpoint(manager, target, head, operation, otherPaths) {
  const { checkpoint, path } = target;
  await verifyCheckpoint(manager, path, checkpoint, target.baselineHead, target.worktreeId);
  if (head === target.baselineHead && !operation) {
    const current = await localTrees(manager, path, checkpoint.workingTree);
    if (current.indexTree === checkpoint.indexTree && current.workingTree === checkpoint.workingTree) {
      return { restored: true, collisions: [] };
    }
  }
  const entries = (await manager.gitOutput(path, ["ls-tree", "-rz", checkpoint.workingTree])).split("\0").filter(Boolean)
    .map(line => { const tab = line.indexOf("\t"); return [line.slice(tab + 1), line.slice(0, tab).split(" ")]; });
  const files = new Map(entries);
  const parents = new Set();
  for (const [name] of entries) {
    for (let dir = dirname(name); dir !== "." && !parents.has(dir); dir = dirname(dir)) parents.add(dir);
  }
  const collisions = [];
  const check = async name => {
    const file = files.get(name);
    if (!file) {
      if (parents.has(name)) { collisions.push(name); return; }
      for (let dir = dirname(name); dir !== "."; dir = dirname(dir)) if (files.has(dir)) { collisions.push(name); break; }
      return;
    }
    const [mode,, oid] = file;
    const info = await lstat(join(path, name));
    if (mode === "120000" && info.isSymbolicLink()) {
      const bytes = (await manager.execFile("git", ["-C", path, "cat-file", "blob", oid], {encoding:"buffer"})).stdout;
      if (bytes.equals(await readlink(join(path, name), {encoding:"buffer"}))) return;
    } else if (info.isFile() && mode === (info.mode & 0o111 ? "100755" : "100644")) {
      if ((await manager.gitOutput(path, ["hash-object", `--path=${name}`, "--", name])).trim() === oid) return;
    }
    collisions.push(name);
  };
  for (const entry of otherPaths) {
    const name = entry.replace(/\/$/u, "");
    if (entry.endsWith("/") && parents.has(name)) {
      const children = (await manager.gitOutput(path, ["--literal-pathspecs", "ls-files", "--others", "-z", "--", name])).split("\0").filter(Boolean);
      if (children.some(child => child.endsWith("/"))) collisions.push(name);
      else for (const child of children) await check(child);
    } else await check(name);
  }
  return { restored: false, collisions };
}

export async function restoreCheckpoint(manager, target) {
  const { checkpoint, path } = target;
  await manager.runGit(path, ["restore", `--source=${checkpoint.workingTree}`, "--staged", "--worktree", "--", "."]);
  await manager.runGit(path, ["restore", `--source=${checkpoint.indexTree}`, "--staged", "--", "."]);
  const restored = await localTrees(manager, path, checkpoint.workingTree);
  if (restored.indexTree !== checkpoint.indexTree || restored.workingTree !== checkpoint.workingTree) {
    throw error("The restored target differs from its saved index or working tree. The checkpoint was retained.");
  }
}
