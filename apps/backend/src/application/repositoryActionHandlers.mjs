import { gitTargetError } from "../runtime/projectGitTarget.mjs";

// Repository-level operations use repository/worktree identity, never a concrete
// Provider adapter. Confirmation fields are passed through to the Git authority.
export function createRepositoryActionHandlers({
  store, gitWorkspaces, projectToolsets, gitCommitProtection, gitHubPushes,
  rebuildAndRestartRepositoryService, generateUnownedWorktreeCommitMessage,
  resolveRepositoryCommitProtection, markdownCommitPolicy
}) {
  async function resolveRepositoryContext(repositoryId) {
    const repository = await store.getGitRepository(repositoryId);
    if (!repository) return null;
    const worktrees = await store.listGitWorktrees(repositoryId);
    const main = worktrees.find((worktree) => worktree.isMain && worktree.availability === "available");
    if (!main?.path) return null;
    return {
      id: repository.id,
      mainPath: main.canonicalPath || main.path,
      mainWorkspaceId: main.worktreeId,
      mainBranch: main.branchName, workspaceCount: worktrees.length
    };
  }

  async function performRepositoryDevelopmentServiceAction(repository, action, input = {}) {
    if (!["initialize", "update", "profile", "start", "restart", "stop"].includes(action)) {
      const error = new Error(`Unsupported development service action: ${action}`);
      error.code = "INVALID_REPOSITORY_ACTION";
      throw error;
    }
    if (action === "initialize" || action === "update") {
      const error = new Error("Repository Toolset initialization requires an authenticated Project Session.");
      error.code = "TOOLSET_PERMISSION_DENIED";
      error.statusCode = 403;
      throw error;
    }
    if (action === "profile") {
      const profileId = String(input.profileId ?? "").trim();
      if (!profileId) throw new Error("A Corptie service profile is required.");
      return projectToolsets.selectProfile(repository.mainPath, profileId);
    }
    if (action === "start" || action === "restart") {
      return rebuildAndRestartRepositoryService(repository.mainPath);
    }
    return projectToolsets.run(repository.mainPath, "stop");
  }

  async function performRepositoryWorkspaceAction(repository, workspaceId, action, input = {}, authority = {kind:"local_user"}) {
    if (!["commit-prepare", "commit-message", "commit", "merge", "synchronize", "delete", "restart", "push"].includes(action)) {
      const error = new Error(`Unsupported workspace action: ${action}`);
      error.code = "INVALID_REPOSITORY_ACTION";
      throw error;
    }
    const status = await gitWorkspaces.repositoryStatusForPath(repository.mainPath, repository.id, {
      inspectionLevel: "session", activeWorkspaceId: workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      forceFresh: true,
      reason: `workspace_action_${action}_preflight`
    });
    const workspace = status.worktrees.find((candidate) => candidate.worktreeId === workspaceId);
    if (!workspace || workspace.availability !== "available") {
      const error = new Error("The selected workspace is unavailable or does not belong to this Repository.");
      error.code = "WORKSPACE_NOT_FOUND";
      throw error;
    }
    if (authority?.desktopTarget && (workspace.headOid !== authority.desktopTarget.head ||
        workspace.branchName !== authority.desktopTarget.branch)) throw gitTargetError("WORKTREE_HEAD_CHANGED");
    const scope = status.projectGitBinding ? { projectGitBinding: status.projectGitBinding } : {};
    if (["merge", "synchronize", "delete"].includes(action) && workspace.isProjectMaintenance) {
      throw gitTargetError("PROJECT_MAINTENANCE_WORKTREE");
    }
    if (action === "commit-prepare") {
      if (workspace.dirty !== true) throw new Error("The selected workspace has no uncommitted changes.");
      const protection=await gitCommitProtection.inspect(workspace.path);
      if(!markdownCommitPolicy) return protection;
      // Keep legacy protection fields for older paired clients while newer
      // clients consume the versioned, combined preparation contract.
      return {...protection,...await markdownCommitPolicy.inspectCommitPolicy({repository,workspace,authority}),protection};
    }
    if (action === "commit-message") {
      if (workspace.dirty !== true) throw new Error("The selected workspace has no uncommitted changes.");
      const commitMessage = await generateUnownedWorktreeCommitMessage(null, workspace.path, workspace);
      return { commitMessage };
    }
    if (action === "restart") {
      const toolset = await projectToolsets.inspect(workspace.path);
      if (!toolset.configured) {
        throw new Error("Configure the Corptie Scripts Tools Set before restarting from this workspace.");
      }
      return rebuildAndRestartRepositoryService(workspace.path, workspace.path);
    }
    if (action === "synchronize") {
      if (input.expectedHeadOid != null && workspace.headOid !== input.expectedHeadOid) {
        throw gitTargetError("WORKTREE_HEAD_CHANGED");
      }
      return gitWorkspaces.synchronizeWorktreeWithMainForRepository({
        repositoryId: repository.id,
        workingDirectory: status.mainPath ?? repository.mainPath,
        sourceWorktreeId: workspaceId,
        ...scope,
        expectedBranchName: input.expectedBranchName
      });
    }
    if (action === "delete") {
      return gitWorkspaces.removeWorktreeForRepository({
        repositoryId: repository.id, releaseOccupants: true,
        workingDirectory: status.mainPath ?? repository.mainPath,
        sourceWorktreeId: workspaceId,
        ...scope,
        deleteBranch: input.deleteBranch !== false,
        forceDeleteUnmerged: input.forceDeleteUnmerged === true,
        acknowledgeIrrecoverable: input.acknowledgeIrrecoverable === true,
      });
    }
    if (action === "push") {
      return gitHubPushes.pushBranch({ workingDirectory: workspace.path });
    }
    if(action==="commit" && markdownCommitPolicy) return markdownCommitPolicy.commit({repository,workspace,authority},input,
      ()=>resolveRepositoryCommitProtection(workspace,input));
    await resolveRepositoryCommitProtection(workspace, input);
    if (action === "commit") {
      return gitWorkspaces.commitWorktreeChangesForRepository({
        repositoryId: repository.id,
        workingDirectory: status.mainPath ?? repository.mainPath,
        sourceWorktreeId: workspaceId,
        ...scope,
        commitMessage: input.commitMessage
      });
    }
    return gitWorkspaces.mergeWorktreeIntoMainForRepository({
      repositoryId: repository.id,
      workingDirectory: status.mainPath ?? repository.mainPath,
      sourceWorktreeId: workspaceId,
      ...scope,
      commitMessage: input.commitMessage,
      synchronizeSource: input.synchronizeSource === true
    });
  }

  return { resolveRepositoryContext, performRepositoryDevelopmentServiceAction, performRepositoryWorkspaceAction };
}
