import { availableShortWorktreePath, createGitWorktree } from "../utils/createGitWorktree.mjs";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { inspectGitWorkspace, listGitWorktrees } from "../utils/gitWorktreeInventory.mjs";
import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import { withGitWriteResources, withWorktreeOperationLock } from "./worktreeOperationLock.mjs";
import { assertGitBindingCurrent, gitTargetError, maintenanceBinding, sameGitBinding } from "./projectGitTarget.mjs";

const branchError = (code, message, statusCode = 409) => Object.assign(new Error(message), { code, statusCode });
const localPrefix = "refs/heads/";
const remotePrefix = "refs/remotes/";
const fields = ["refname", "objectname", "upstream", "upstream:remotename", "upstream:remoteref", "upstream:track,nobracket", "symref"];
const shortTrackingName = ref => ref.replace(/^refs\/(?:remotes|heads)\//u, "");

export class RepositoryBranches {
  constructor({ store, gitWorkspaces }) {
    this.store = store;
    this.git = gitWorkspaces;
  }

  async #root(repositoryId) {
    const path = await this.store.resolveWorkspacePath(repositoryId);
    if (!path) throw branchError("REPOSITORY_UNAVAILABLE", "The repository checkout is unavailable.", 404);
    const identity = await inspectGitWorkspace(path, { execFile: this.git.execFile });
    if (identity.repositoryId !== repositoryId) throw branchError("REPOSITORY_IDENTITY_CHANGED", "The repository checkout has changed.");
    return identity;
  }

  async #command(path, args) {
    try {
      const result = await this.git.execFile("git", ["-C", path, ...args], {
        encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 120000,
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }
      });
      return String(result.stdout ?? "");
    } catch (error) {
      const detail = redactInlineSecrets(String(error.stderr || error.message).trim());
      throw branchError("BRANCH_GIT_FAILED", detail || "Git could not complete the branch operation.");
    }
  }

  async projectInventory(anchor) {
    // A picker only needs refs and checkout ownership, not reachability.
    return this.#inventory(anchor, true);
  }

  async #inventory(root, forProject = false) {
    // Computing upstream:track walks history for each branch. The project picker
    // only needs the upstream ref to detect duplicate maintenance directions.
    const format = forProject ? "%(refname)%00%(objectname)%00%(upstream)%00%00%00%00%(symref)"
      : fields.map(field => "%(" + field + ")").join("%00");
    const [rows, trees, remotes, fetchStat] = await Promise.all([
      this.#command(root.path, ["for-each-ref", "--sort=refname", "--format=" + format, "refs/heads", "refs/remotes"]),
      listGitWorktrees(root.path, { execFile: this.git.execFile }),
      this.#command(root.path, ["remote"]),
      stat(resolve(root.gitDirCanonicalPath, "FETCH_HEAD")).catch(error => { if (error.code !== "ENOENT") throw error; })
    ]);
    const main = trees[0];
    const pending = new Set(!forProject && main?.headOid ? (await this.#command(root.path,
      ["for-each-ref", "--no-merged=" + main.headOid, "--format=%(refname)", "refs/heads"])).trimEnd().split("\n") : []);
    const paths = new Map(trees.filter(tree => tree.branchRef).map(tree => [tree.branchRef, tree.path]));
    const remoteBranches = [], branches = [], remoteTips = {};
    for (const row of rows.trimEnd().split("\n").filter(Boolean)) {
      const [ref, headOid, upstreamRef, remote, remoteRef, track, symref] = row.split("\0");
      if (ref.startsWith(remotePrefix)) {
        if (!symref) {
          const name = ref.slice(remotePrefix.length);
          remoteBranches.push(name);
          remoteTips[name] = headOid;
        }
        continue;
      }
      const ahead = upstreamRef && track !== "gone" ? Number(track.match(/ahead (\d+)/u)?.[1] ?? 0) : null;
      const behind = upstreamRef && track !== "gone" ? Number(track.match(/behind (\d+)/u)?.[1] ?? 0) : null;
      const status = !upstreamRef ? "no_upstream" : track === "gone" ? "gone" : ahead && behind ? "diverged"
        : ahead ? "ahead" : behind ? "behind" : "up_to_date";
      branches.push({ name: ref.slice(localPrefix.length), headOid, worktreePath: paths.get(ref) ?? null,
        pendingIntegration: pending.has(ref), upstream: upstreamRef ? shortTrackingName(upstreamRef) : null,
        remote: remote || null, upstreamGone: status === "gone", ahead, behind, status,
        upstreamRef: upstreamRef || null, remoteRef: remoteRef || null });
    }
    return { branches, ...(forProject && {remoteTips}), remotes: remotes.trimEnd().split("\n").filter(Boolean), remoteBranches,
      // This is Git’s FETCH_HEAD timestamp for the repository checkout used
      // by fetch/pull here. It is not a per-remote freshness guarantee.
      lastFetchAt: fetchStat?.mtime.toISOString() ?? null };
  }

  async list(repositoryId) {
    const root = await this.#root(repositoryId);
    const inventory = await this.#inventory(root);
    const bindings = await this.store.listProjectGitBindings?.(repositoryId) ?? [];
    if (!bindings.length) return inventory;
    const trees = await this.store.listGitWorktrees(repositoryId);
    const owners = new Map();
    for (const tree of trees) {
      if (!tree.branchName) continue;
      const binding = maintenanceBinding(bindings, tree);
      owners.set(tree.branchName, binding?.projectId ?? await this.store.getWorktreeProjectId(tree.worktreeId));
    }
    // One reachability walk per maintenance tip, independent of task count.
    const pendingByProject = new Map();
    for (const binding of bindings) {
      const target = inventory.branches.find(row => row.name === binding.branchName);
      const tree = trees.find(row => row.worktreeId === binding.worktreeId);
      if (binding.status !== "ready" || !target?.headOid || tree?.branchName !== binding.branchName) continue;
      const refs = await this.#command(root.path, ["for-each-ref", "--no-merged=" + target.headOid, "--format=%(refname)", "refs/heads"]);
      pendingByProject.set(binding.projectId, new Set(refs.trimEnd().split("\n")));
    }
    for (const branch of inventory.branches) {
      const owner = owners.get(branch.name);
      if (bindings.some(row => row.branchName === branch.name)) branch.pendingIntegration = false;
      else if (bindings.some(row => row.projectId === owner)) {
        branch.pendingIntegration = pendingByProject.get(owner)?.has(localPrefix + branch.name) ?? true;
      }
    }
    return inventory;
  }

  async compareToTarget(repositoryId, target) {
    const root = await this.#root(repositoryId);
    const refs = await this.#command(root.path, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads"]);
    const targetRow = refs.trimEnd().split("\n").map(row => row.split("\0")).find(([ref]) => ref === localPrefix + target);
    if (!targetRow) throw branchError("BRANCH_NOT_FOUND", "The target branch is no longer available.", 404);
    const rows = await this.#command(root.path, ["for-each-ref",
      "--format=%(refname)%00%(ahead-behind:" + targetRow[1] + ")", "refs/heads"]);
    // A maintenance ref remains protected even when it has no live checkout.
    const bindings = await this.store.listProjectGitBindings?.(repositoryId) ?? [];
    const maintenance = new Set(bindings.map(binding => binding.branchName));
    return rows.trimEnd().split("\n").filter(Boolean).map(row => {
      const [ref, counts] = row.split("\0");
      const [ahead, behind] = counts.split(" ").map(Number);
      const name = ref.slice(localPrefix.length);
      return { name, ahead, behind, ...(maintenance.has(name) && { isProjectMaintenance: true }) };
    });
  }

  #requireRemote(inventory, name) {
    if (typeof name !== "string" || !inventory.remotes.includes(name) || !name || name.startsWith("-") || /[:\x00-\x20]/u.test(name)) {
      throw branchError("INVALID_REMOTE", "Select a configured repository remote.", 400);
    }
    return name;
  }

  async #checkout(root, branch) {
    let path = branch.worktreePath;
    if (!path) {
      const configured = this.git.taskWorktreesRoot;
      const base = typeof configured === "function" ? configured({ repositoryId: root.repositoryId, mainPath: root.path }) : configured;
      const directory = resolve(base ?? resolve(dirname(root.path), ".corptie-worktrees-" + root.repositoryId.split(":").at(-1)));
      path = await availableShortWorktreePath(directory, "br", branch.name);
      await createGitWorktree(this.#command.bind(this), root.path, { targetPath: path, branch: branch.name });
    }
    const snapshot = await this.git.operationSnapshot(path);
    const tree = snapshot.worktrees.find(tree => tree.branchName === branch.name && tree.path === path);
    if (snapshot.repository.id !== root.repositoryId || !tree || tree.availability !== "available") {
      throw branchError("BRANCH_CHECKOUT_CHANGED", "The branch checkout changed. Refresh and retry.");
    }
    await this.store.upsertGitWorkspaceSnapshot(snapshot);
    return { worktreeId: tree.worktreeId };
  }

  async perform(repositoryId, input) {
    if (!input || !["fetch", "pull", "push", "set_upstream", "checkout"].includes(input.action) || typeof input.branch !== "string") {
      throw branchError("INVALID_BRANCH_ACTION", "Select a branch and a supported action.", 400);
    }
    const root = await this.#root(repositoryId);
    const initial = await this.#inventory(root);
    const first = initial.branches.find(branch => branch.name === input.branch);
    if (!first) throw branchError("BRANCH_NOT_FOUND", "The local branch is unavailable.", 404);
    const reviewed = maintenanceBinding(await this.store.listProjectGitBindings?.(repositoryId) ?? [], { branchName: first.name });
    const path = first.worktreePath ?? root.path;
    return withWorktreeOperationLock(path, () => withGitWriteResources(repositoryId, path, null, async () => {
      const inventory = await this.#inventory(await this.#root(repositoryId));
      const branch = inventory.branches.find(branch => branch.name === input.branch);
      const bindings = await this.store.listProjectGitBindings?.(repositoryId) ?? [];
      const binding = maintenanceBinding(bindings, { branchName: input.branch });
      if (input.projectId && binding && binding.projectId !== input.projectId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
      if (input.action !== "fetch" && (binding || reviewed)) {
        if (!sameGitBinding(binding, reviewed)) throw gitTargetError();
        if (binding.status !== "ready" || !branch?.worktreePath) throw gitTargetError("PROJECT_GIT_BINDING_UNAVAILABLE");
        const tree = await inspectGitWorkspace(branch.worktreePath, { execFile: this.git.execFile });
        if (tree.repositoryId !== repositoryId || tree.worktreeId !== binding.worktreeId) throw gitTargetError();
      }
      if (!branch || branch.worktreePath !== first.worktreePath) {
        if (input.action === "checkout" && branch?.worktreePath) return this.#checkout(root, branch);
        throw branchError("BRANCH_CHANGED", "The local branch checkout changed. Refresh and retry.");
      }
      if (branch.name.startsWith("-")) throw branchError("INVALID_BRANCH", "Git cannot safely operate on this branch name.");
      try {
        switch (input.action) {
          case "checkout": return await this.#checkout(root, branch);
          case "set_upstream":
            if (!inventory.remoteBranches.includes(input.upstream)) throw branchError("INVALID_UPSTREAM", "Select an existing remote-tracking branch.");
            await this.#command(root.path, ["branch", "--set-upstream-to=" + remotePrefix + input.upstream, "--", branch.name]);
            break;
          case "fetch":
            await this.#command(root.path, ["fetch", "--prune", "--no-recurse-submodules", "--", this.#requireRemote(inventory, input.remote ?? branch.remote)]);
            break;
          case "push": {
            const publish = !branch.upstream || (branch.upstreamGone && input.remote != null);
            const remote = this.#requireRemote(inventory, publish ? input.remote ?? branch.remote : branch.remote);
            const source = localPrefix + branch.name;
            const destination = publish ? source : branch.remoteRef;
            if (!destination?.startsWith(localPrefix)) throw branchError("INVALID_UPSTREAM", "The upstream destination must be a branch.");
            await this.#command(root.path, ["-c", "remote." + remote + ".mirror=false", "push", "--no-follow-tags",
              "--recurse-submodules=no", ...(publish ? ["--set-upstream"] : []), "--", remote, source + ":" + destination]);
            break;
          }
          case "pull": {
            if (!branch.upstreamRef) throw branchError("UPSTREAM_REQUIRED", "Set an upstream before pulling.");
            if (branch.remote === "." && bindings.length) {
              const trees = await this.store.listGitWorktrees(repositoryId);
              const owner = async ref => {
                const maintenance = bindings.find(row => localPrefix + row.branchName === ref);
                const tree = trees.find(row => row.branchName && localPrefix + row.branchName === ref);
                return maintenance?.projectId ?? (tree && await this.store.getWorktreeProjectId(tree.worktreeId));
              };
              const current = await owner(localPrefix + branch.name);
              const upstream = await owner(branch.upstreamRef);
              if (current !== upstream && (current || upstream)) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
            }
            if (branch.remote !== ".") {
              await this.#command(root.path, ["fetch", "--prune", "--no-recurse-submodules", "--", this.#requireRemote(inventory, branch.remote)]);
            }
            const upstream = (await this.#command(root.path, ["rev-parse", "--verify", branch.upstreamRef + "^{commit}"])).trim();
            if (branch.worktreePath) {
              const identity = await inspectGitWorkspace(path, { execFile: this.git.execFile });
              if (identity.repositoryId !== repositoryId || (await this.#command(path, ["symbolic-ref", "--quiet", "HEAD"])).trim() !== localPrefix + branch.name) {
                throw branchError("BRANCH_CHANGED", "The checked-out branch changed. Refresh and retry.");
              }
              if (await this.git.integrationOperationState(path)) {
                throw branchError("WORKTREE_BUSY", "Finish the Git operation before pulling.");
              }
              await assertGitBindingCurrent(this.store, binding);
              await this.#command(path, ["merge", "--ff-only", "--no-autostash", upstream]);
            } else {
              // Git fetch refuses non-fast-forwards and destinations checked out
              // in any Worktree, including checkouts created outside Corptie.
              const ancestor = (await this.#command(root.path, ["merge-base", branch.headOid, upstream])).trim();
              if (ancestor === upstream) break;
              await this.#command(root.path, ["fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "--", ".", upstream + ":" + localPrefix + branch.name]);
            }
            break;
          }
        }
        return {};
      } finally {
        this.git.invalidateInspectionCache(repositoryId, "branch_" + input.action);
      }
    }));
  }
}
