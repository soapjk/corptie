import { AsyncLocalStorage } from "node:async_hooks";

// Carry the reviewed revision across nested Git helpers and lock queues.
export const gitWriteBinding = new AsyncLocalStorage();

// Only the Store can establish ownership. A path, a branch name and isMain
// identify a checkout, but none of them establish a Project's write scope.
export function gitTargetError(code = "PROJECT_GIT_BINDING_CHANGED") {
  const message = {
    PROJECT_GIT_BINDING_CHANGED: "项目维护分支已变更，请刷新后重新确认操作。",
    WORKTREE_HEAD_CHANGED: "工作树提交已变化，请刷新后重新确认同步。",
    PROJECT_GIT_BINDING_UNAVAILABLE: "项目维护工作树或分支不可用，请先恢复项目绑定。",
    PROJECT_GIT_SCOPE_MISMATCH: "工作树不属于同一项目，不能在此操作中跨项目集成。",
    PROJECT_MAINTENANCE_WORKTREE: "项目维护工作树及其分支受保护，不能作为任务工作树处理。"
  }[code];
  return Object.assign(new Error(message), { code, statusCode: 409 });
}

export function sameGitBinding(left, right) {
  return !left && !right || Boolean(left && right && left.projectId === right.projectId
    && left.repositoryId === right.repositoryId && left.worktreeId === right.worktreeId
    && left.branchName === right.branchName && left.revision === right.revision && left.status === right.status);
}

export async function projectGitBinding(store, repositoryId, projectId, expected) {
  const binding = projectId ? await store.getProjectGitBinding?.(projectId) ?? null : null;
  if (expected !== undefined && !sameGitBinding(binding, expected)) throw gitTargetError();
  if (!binding) return null; // Unmigrated Projects retain the physical main checkout.
  if (binding.repositoryId !== repositoryId || binding.projectId !== projectId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
  if (binding.status !== "ready" || !binding.worktreeId || !binding.branchName || binding.revision == null) {
    throw gitTargetError("PROJECT_GIT_BINDING_UNAVAILABLE");
  }
  return { ...binding };
}

export async function logicalProjectId(store, logical) {
  if (logical.projectId) return logical.projectId;
  const session = logical.legacySessionId && await store.getSession?.(logical.legacySessionId);
  if (session?.projectId) return session.projectId;
  const workerSessionId = logical.workerSessionId ?? session?.workerSessionId;
  return workerSessionId ? (await store.getWorkerSession?.(workerSessionId))?.project_id : null;
}

export async function sourceGitBinding(store, repositoryId, worktreeIds, projectId, expected) {
  const owners = new Set();
  if (projectId) owners.add(projectId);
  if (store.getWorktreeProjectId) {
    for (const id of new Set(worktreeIds.filter(Boolean))) {
      const owner = await store.getWorktreeProjectId(id);
      if (owner) owners.add(owner);
    }
  }
  if (owners.size > 1) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
  return projectGitBinding(store, repositoryId, owners.values().next().value, expected);
}

export function maintenanceBinding(bindings, tree) {
  // Keep the ref protected even if the checkout has been detached, moved,
  // recreated or is temporarily inaccessible.
  return bindings.find(binding => binding.worktreeId === tree.worktreeId
    || (tree.branchName && binding.branchName === tree.branchName));
}

export async function assertTaskWorktree(store, repositoryId, tree, projectId = null) {
  if (tree.repositoryId && tree.repositoryId !== repositoryId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
  const bindings = await store.listProjectGitBindings?.(repositoryId) ?? [];
  if (maintenanceBinding(bindings, tree)) throw gitTargetError("PROJECT_MAINTENANCE_WORKTREE");
  if (projectId && tree.worktreeId) {
    const owner = await store.getWorktreeProjectId?.(tree.worktreeId);
    if (owner && owner !== projectId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
  }
}

export function maintenanceTree(worktrees, binding) {
  const tree = worktrees.find(row => binding ? row.worktreeId === binding.worktreeId : row.isMain);
  if (binding && (!tree || tree.isDetached || tree.branchName !== binding.branchName
    || tree.availability !== "available" || tree.repositoryId && tree.repositoryId !== binding.repositoryId)) {
    throw gitTargetError("PROJECT_GIT_BINDING_UNAVAILABLE");
  }
  return tree;
}

export async function maintenancePath(store, binding) {
  const tree = await store.getGitWorktree(binding.worktreeId, binding.repositoryId);
  const path = tree?.canonicalPath || tree?.path;
  if (!path || tree.repositoryId && tree.repositoryId !== binding.repositoryId
    || tree.worktreeId && tree.worktreeId !== binding.worktreeId) throw gitTargetError("PROJECT_GIT_BINDING_UNAVAILABLE");
  return path;
}

export async function assertGitBindingCurrent(store, binding) {
  if (binding) await projectGitBinding(store, binding.repositoryId, binding.projectId, binding);
}
