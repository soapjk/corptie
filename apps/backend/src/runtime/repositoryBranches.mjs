import { availableShortWorktreePath, createGitWorktree } from "../utils/createGitWorktree.mjs";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { inspectGitWorkspace, linkedWorktreeRegistrations, listGitWorktrees } from "../utils/gitWorktreeInventory.mjs";
import { reservedOperationRefs } from "../utils/gitWorktreeOperationState.mjs";
import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import { withGitWriteResources, withWorktreeOperationLock } from "./worktreeOperationLock.mjs";
import { assertGitBindingCurrent, gitTargetError, maintenanceBinding, sameGitBinding } from "./projectGitTarget.mjs";

const branchError = (code, message, statusCode = 409) => Object.assign(new Error(message), { code, statusCode });
const localPrefix = "refs/heads/";
const remotePrefix = "refs/remotes/";
const fields = ["refname", "objectname", "upstream", "upstream:remotename", "upstream:remoteref", "upstream:track,nobracket", "symref"];
const shortTrackingName = ref => ref.replace(/^refs\/(?:remotes|heads)\//u, "");

async function detachedOperationRefs(root, trees) {
  const detached = trees.slice(1).filter(tree => tree.isDetached);
  const reserved = new Set();
  if (!detached.length) return reserved;
  const registrations = await linkedWorktreeRegistrations(root);
  for (const tree of detached) {
    const registration = registrations.find(row => row.path === tree.path);
    if (!registration) return null;
    for (const ref of await reservedOperationRefs(registration.gitDirCanonicalPath)) reserved.add(ref);
  }
  return reserved;
}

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

  async #command(path, args, input = null) {
    try {
      const command = this.git.execFile("git", ["-C", path, ...args], {
        encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 120000,
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }
      });
      if (input !== null) {
        // promisified execFile exposes the ChildProcess on the returned promise.
        command.child.stdin.on("error", () => {}); // A rejected transaction can close the pipe early.
        command.child.stdin.end(input);
      }
      const result = await command;
      return String(result.stdout ?? "");
    } catch (error) {
      const detail = redactInlineSecrets(String(error.stderr || error.message).trim());
      throw branchError("BRANCH_GIT_FAILED", detail || "Git could not complete the branch operation.");
    }
  }

  async projectInventory(anchor) {
    // A picker only needs refs and checkout ownership, not reachability.
    return this.#inventory(anchor, "project");
  }

  async #inventory(root, mode = "action") {
    // Computing upstream:track walks history for each branch. The project picker
    // only needs the upstream ref to detect duplicate maintenance directions.
    const forProject = mode === "project";
    const format = forProject ? "%(refname)%00%(objectname)%00%(upstream)%00%00%00%00%(symref)"
      : fields.map(field => "%(" + field + ")").join("%00");
    const [rows, trees, remotes, fetchStat] = await Promise.all([
      this.#command(root.path, ["for-each-ref", "--sort=refname", "--format=" + format, "refs/heads", "refs/remotes"]),
      listGitWorktrees(root.path, { execFile: this.git.execFile }),
      this.#command(root.path, ["remote"]),
      stat(resolve(root.gitDirCanonicalPath, "FETCH_HEAD")).catch(error => { if (error.code !== "ENOENT") throw error; })
    ]);
    const main = trees[0];
    const protectedRefs = new Set(["refs/heads/main", "refs/heads/master", main?.branchRef]);
    const paths = new Map(trees.filter(tree => tree.branchRef).map(tree => [tree.branchRef, tree.path]));
    const remoteBranches = [], branches = [], remoteTips = {};
    for (const row of rows.trimEnd().split("\n").filter(Boolean)) {
      const [ref, headOid, upstreamRef, remote, remoteRef, track, symref] = row.split("\0");
      if (ref.startsWith(remotePrefix)) {
        if (symref && ref.endsWith("/HEAD")) {
          const prefix = ref.slice(0, ref.lastIndexOf("/") + 1);
          if (symref.startsWith(prefix)) protectedRefs.add(localPrefix + symref.slice(prefix.length));
        }
        if (!symref) {
          const name = ref.slice(remotePrefix.length);
          remoteBranches.push(name);
          remoteTips[name] = headOid;
        }
        continue;
      }
      if (symref) {
        protectedRefs.add(ref);
        protectedRefs.add(symref);
      }
      if (upstreamRef.startsWith(localPrefix)) protectedRefs.add(upstreamRef);
      const ahead = upstreamRef && track !== "gone" ? Number(track.match(/ahead (\d+)/u)?.[1] ?? 0) : null;
      const behind = upstreamRef && track !== "gone" ? Number(track.match(/behind (\d+)/u)?.[1] ?? 0) : null;
      const status = !upstreamRef ? "no_upstream" : track === "gone" ? "gone" : ahead && behind ? "diverged"
        : ahead ? "ahead" : behind ? "behind" : "up_to_date";
      branches.push({ name: ref.slice(localPrefix.length), headOid, worktreePath: paths.get(ref) ?? null,
        pendingIntegration: false, upstream: upstreamRef ? shortTrackingName(upstreamRef) : null,
        remote: remote || null, upstreamGone: status === "gone", ahead, behind, status,
        upstreamRef: upstreamRef || null, remoteRef: remoteRef || null });
    }
    if (mode === "management" && main?.headOid) {
      // Read all counts in a single walk. Never pair a count with a ref that
      // moved between reading the upstream information and walking history.
      const compared = await this.#comparisons(root.path, main.headOid).catch(() => null);
      if (compared) {
        const byName = new Map(compared.map(row => [row.name, row]));
        const namedMain = main.branchRef === localPrefix + main.branchName &&
          byName.get(main.branchName)?.headOid === main.headOid;
        const reserved = await detachedOperationRefs(root, trees).catch(() => null);
        for (const branch of branches) {
          const row = byName.get(branch.name);
          const current = row?.headOid === branch.headOid;
          branch.pendingIntegration = current && row.ahead > 0;
          if (branch.worktreePath || !current || !namedMain) continue;
          branch.mainComparison = { target: main.branchName, targetHeadOid: main.headOid,
            ahead: row.ahead, behind: row.behind };
          branch.canDeleteMerged = row.ahead === 0 && reserved !== null &&
            !reserved.has(localPrefix + branch.name) && !protectedRefs.has(localPrefix + branch.name);
        }
      } else {
        // Older Git versions lack %(ahead-behind). Preserve the existing
        // integration flag without offering cleanup on partial evidence.
        const pending = new Set((await this.#command(root.path, ["for-each-ref",
          "--no-merged=" + main.headOid, "--format=%(refname)", "refs/heads"])).trimEnd().split("\n"));
        for (const branch of branches) branch.pendingIntegration = pending.has(localPrefix + branch.name);
      }
    }
    return { branches, ...(forProject && {remoteTips}), remotes: remotes.trimEnd().split("\n").filter(Boolean), remoteBranches,
      // This is Git’s FETCH_HEAD timestamp for the repository checkout used
      // by fetch/pull here. It is not a per-remote freshness guarantee.
      lastFetchAt: fetchStat?.mtime.toISOString() ?? null };
  }

  async list(repositoryId, { readOnly = false } = {}) {
    const root = await this.#root(repositoryId);
    return this.#managementInventory(root, readOnly);
  }

  async #managementInventory(root, readOnly = false) {
    const { repositoryId } = root;
    const inventory = await this.#inventory(root, "management");
    const bindings = await this.store.listProjectGitBindings?.(repositoryId) ?? [];
    const trees = await this.store.listGitWorktrees?.(repositoryId) ?? [];
    const byName = new Map(inventory.branches.map(branch => [branch.name, branch]));
    const maintenanceNames = new Set(bindings.map(binding => binding.branchName));
    const projectIDs = new Set(bindings.map(binding => binding.projectId));
    const owners = new Map();
    for (const tree of trees) {
      const branch = byName.get(tree.branchName);
      if (!branch || (!bindings.length && !branch.canDeleteMerged)) continue;
      const binding = maintenanceBinding(bindings, tree);
      const owner = binding?.projectId ?? await this.store.getWorktreeProjectId?.(tree.worktreeId);
      if (owner) owners.set(tree.branchName, owner);
    }
    // One reachability walk per maintenance tip, independent of task count.
    const pendingByProject = new Map();
    for (const binding of bindings) {
      const target = byName.get(binding.branchName);
      const tree = trees.find(row => row.worktreeId === binding.worktreeId);
      if (binding.status !== "ready" || !target?.headOid || tree?.branchName !== binding.branchName) continue;
      const refs = await this.#command(root.path, ["for-each-ref", "--no-merged=" + target.headOid, "--format=%(refname)", "refs/heads"]);
      pendingByProject.set(binding.projectId, new Set(refs.trimEnd().split("\n")));
    }
    for (const branch of inventory.branches) {
      const owner = owners.get(branch.name);
      if (branch.canDeleteMerged && (readOnly || owner || maintenanceNames.has(branch.name))) {
        branch.canDeleteMerged = false;
      }
      if (maintenanceNames.has(branch.name)) branch.pendingIntegration = false;
      else if (branch.worktreePath && projectIDs.has(owner)) {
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
    // A maintenance ref remains protected even when it has no live checkout.
    const bindings = await this.store.listProjectGitBindings?.(repositoryId) ?? [];
    const maintenance = new Set(bindings.map(binding => binding.branchName));
    return (await this.#comparisons(root.path, targetRow[1])).map(({ name, ahead, behind }) => ({
      name, ahead, behind, ...(maintenance.has(name) && { isProjectMaintenance: true })
    }));
  }

  async #comparisons(path, targetHeadOid) {
    const rows = await this.#command(path, ["--no-replace-objects", "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(ahead-behind:" + targetHeadOid + ")", "refs/heads"]);
    return rows.trimEnd().split("\n").filter(Boolean).map(row => {
      const [ref, headOid, counts] = row.split("\0");
      if (!/^\d+ \d+$/u.test(counts)) throw branchError("BRANCH_COMPARISON_UNAVAILABLE", "Invalid Git branch comparison.");
      const [ahead, behind] = counts.split(" ").map(Number);
      return { name: ref.slice(localPrefix.length), headOid, ahead, behind };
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
    if (input?.action === "delete_merged") return this.#deleteMerged(repositoryId, input);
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

  async #deleteMerged(repositoryId, { target, branches }) {
    const validTip = tip => typeof tip?.name === "string" && tip.name.length > 0 &&
      typeof tip.headOid === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tip.headOid);
    if (!validTip(target) || !Array.isArray(branches) || !branches.length ||
        !branches.every(validTip) || new Set(branches.map(row => row.name)).size !== branches.length) {
      throw branchError("INVALID_BRANCH_ACTION", "Select the local branches to delete and review their commits.", 400);
    }
    const root = await this.#root(repositoryId);
    return withWorktreeOperationLock(root.path, () => withGitWriteResources(repositoryId, root.path, null, async () => {
      const current = await this.#root(repositoryId);
      const changed = () => branchError("BRANCH_CHANGED", "The branches changed. Refresh and review the selection again.");
      if (current.worktreeId !== root.worktreeId || current.path !== root.path) throw changed();
      const inventory = await this.#managementInventory(current);
      const byName = new Map(inventory.branches.map(branch => [branch.name, branch]));
      const selected = branches.map(tip => {
        const branch = byName.get(tip.name);
        if (!branch?.canDeleteMerged || branch.headOid !== tip.headOid ||
            branch.mainComparison.target !== target.name || branch.mainComparison.targetHeadOid !== target.headOid) {
          throw changed();
        }
        return branch;
      });
      if (await this.store.getLatestWorktreeIntegrationJob?.(repositoryId)) {
        throw branchError("WORKTREE_BUSY", "Finish the active integration before deleting local branches.");
      }
      const trees = await listGitWorktrees(current.path, { execFile: this.git.execFile });
      const occupied = new Set(trees.map(row => row.branchName));
      const reserved = await detachedOperationRefs(current, trees);
      const bindings = await this.store.listProjectGitBindings?.(repositoryId) ?? [];
      if (!reserved || trees[0]?.branchName !== target.name || trees[0]?.headOid !== target.headOid ||
          selected.some(row => occupied.has(row.name) || reserved.has(localPrefix + row.name)
            || maintenanceBinding(bindings, { branchName: row.name }))) {
        throw changed();
      }

      // Compare-and-delete in one Git ref transaction. A moving target or any
      // changed source rejects the entire batch. Never dereference a symbolic ref.
      const commands = ["start", "verify " + localPrefix + target.name, target.headOid];
      for (const branch of selected) commands.push("delete " + localPrefix + branch.name, branch.headOid);
      commands.push("commit");
      try {
        await this.#command(current.path, ["update-ref", "--no-deref", "--stdin", "-z"], commands.join("\0") + "\0");
        const deleted = selected.map(branch => branch.name);
        const retainedSettings = await this.#removeBranchSettings(current.path, deleted);
        return { deleted, retainedSettings };
      } finally {
        this.git.invalidateInspectionCache(repositoryId, "branch_delete_merged");
      }
    }));
  }

  // update-ref leaves the old tracking configuration in place. Remove only
  // matching local sections and report failures separately from ref deletion.
  async #removeBranchSettings(path, deleted) {
    try {
      const keys = await this.#command(path, ["config", "--local", "--name-only", "--list", "-z"]);
      const configured = new Set(keys.split("\0").filter(key => key.startsWith("branch."))
        .map(key => key.slice("branch.".length, key.lastIndexOf("."))));
      const retained = [];
      for (const name of deleted.filter(name => configured.has(name))) {
        try {
          const refs = await this.#command(path, ["for-each-ref", "--format=%(refname)", localPrefix + name]);
          if (refs.trimEnd().split("\n").includes(localPrefix + name)) retained.push(name);
          else await this.#command(path, ["config", "--local", "--remove-section", "branch." + name]);
        } catch { retained.push(name); }
      }
      return retained;
    } catch { return deleted; }
  }
}
