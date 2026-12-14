import { recoverableAgentWorkDir } from "../runtime/agentWorkDir.mjs";
import { maintenanceBinding } from "../runtime/projectGitTarget.mjs";
import { asyncFilter } from "../utils/asyncCollections.mjs";

// Inspects recovery choices without changing Session bindings. Inventory refresh
// may update known worktrees, but failure retains the last known candidates.
export function createSessionWorkspaceInspection({
  store, gitWorkspaces, assertWorkspaceRouteUsable, createGitWorkspaceSnapshot
}) {
  async function sessionDeletionPlan(sessionId) {
    if (!String(sessionId).startsWith("codex:")) return { requiresWorktreeMerge: false };
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical?.activeBinding) return { requiresWorktreeMerge: false };
    try {
      await assertWorkspaceRouteUsable({
        store,
        logicalSession: logical,
        providerThreadId: logical.activeThreadId
      });
    } catch (error) {
      if (["WORKSPACE_UNAVAILABLE", "WORKSPACE_IDENTITY_CHANGED"].includes(error?.code)) {
        const worktree = logical.activeWorkspaceId
          ? await store.getGitWorktree(logical.activeWorkspaceId, logical.repositoryId)
          : null;
        return {
          requiresWorktreeMerge: false,
          workspaceUnavailable: true,
          sourcePath: logical.activeBinding.boundCwd,
          sourceBranch: worktree?.branchName ?? null,
          unavailableReason: error.message
        };
      }
      throw error;
    }
    return gitWorkspaces.sessionDeletionPlan(logical.logicalSessionId);
  }

  async function sessionWorkspaceRecoveryStatus(sessionId) {
    const session = await store.getSession(sessionId);
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!session || !logical?.activeBinding) {
      const error = new Error("Session workspace route not found.");
      error.statusCode = 404;
      throw error;
    }
    let workspaceError = null;
    try {
      await assertWorkspaceRouteUsable({
        store,
        logicalSession: logical,
        providerThreadId: logical.activeThreadId
      });
      return { orphaned: false, worktrees: [] };
    } catch (error) {
      if (!["WORKSPACE_UNAVAILABLE", "WORKSPACE_IDENTITY_CHANGED"].includes(error?.code)) throw error;
      workspaceError = error;
    }
    if (!logical.repositoryId) {
      const agent = await store.getAgent(session.agentId);
      const recoveryTarget = workspaceError?.code === "WORKSPACE_UNAVAILABLE"
        ? recoverableAgentWorkDir(agent, logical.activeBinding.boundCwd)
        : null;
      return {
        orphaned: true,
        recoveryKind: recoveryTarget ? "agentWorkspace" : "unavailable",
        originalPath: logical.activeBinding.boundCwd,
        originalBranchName: null,
        canRebuild: Boolean(recoveryTarget),
        worktrees: []
      };
    }
    const original = logical.activeWorkspaceId ? await store.getGitWorktree(logical.activeWorkspaceId, logical.repositoryId) : null;
    const inventory = await store.listGitWorktrees(logical.repositoryId);
    const bindings = await store.listProjectGitBindings?.(logical.repositoryId) ?? [];
    const projectId = session.projectId ?? logical.projectId ?? (original && await store.getWorktreeProjectId?.(original.worktreeId));
    const binding = bindings.find(entry => entry.projectId === projectId);
    const knownMain = inventory.find((worktree) => {
      return (binding ? worktree.worktreeId === binding.worktreeId : worktree.isMain)
        && worktree.availability === "available";
    });
    let available = inventory.filter((worktree) => {
      return worktree.availability === "available" && worktree.worktreeId !== logical.activeWorkspaceId;
    });
    if (knownMain?.path) {
      try {
        const snapshot = await createGitWorkspaceSnapshot(knownMain.path);
        available = snapshot.worktrees.filter((worktree) => {
          return worktree.availability === "available" && worktree.worktreeId !== logical.activeWorkspaceId;
        });
      } catch {
        // Preserve the last known inventory; route validation still prevents unsafe use.
      }
    }
    if (bindings.length) available = await asyncFilter(available, async tree => {
      const protectedBy = maintenanceBinding(bindings, tree);
      if (protectedBy) return protectedBy.projectId === projectId && protectedBy.status === "ready"
        && protectedBy.worktreeId === tree.worktreeId && protectedBy.branchName === tree.branchName;
      const owner = await store.getWorktreeProjectId(tree.worktreeId);
      return binding ? owner === projectId : !bindings.some(entry => entry.projectId === owner);
    });
    return {
      orphaned: true,
      recoveryKind: "gitWorktree",
      originalPath: logical.activeBinding.boundCwd,
      originalBranchName: original?.branchName ?? null,
      canRebuild: Boolean(original?.branchName && !original.isMain && !maintenanceBinding(bindings, original)
        && (!binding || binding.status === "ready")),
      worktrees: available.map((worktree) => ({
        worktreeId: worktree.worktreeId,
        path: worktree.canonicalPath || worktree.path,
        branchName: worktree.branchName,
        isMain: worktree.isMain,
        availability: worktree.availability
      }))
    };
  }

  return { sessionDeletionPlan, sessionWorkspaceRecoveryStatus };
}
