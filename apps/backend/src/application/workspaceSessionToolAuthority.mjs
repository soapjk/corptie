export function createWorkspaceSessionToolAuthority({
  store, collaborationCore, getSessionWorkspaceOperations
}) {
  async function workspaceInventory(logical) {
    return {
      logicalSessionId: logical.logicalSessionId,
      activeWorktreeId: logical.activeWorkspaceId,
      activeRepositoryId: logical.repositoryId,
      workspaces: (await store.listAllGitWorktrees()).map((worktree) => ({
        id: worktree.worktreeId,
        repositoryId: worktree.repositoryId,
        path: worktree.canonicalPath || worktree.path,
        availability: worktree.availability,
        branchName: worktree.branchName,
        headOid: worktree.headOid,
        detached: worktree.isDetached,
        isMain: worktree.isMain
      }))
    };
  }

  async function requireAgentLogicalSession(agentId) {
    const agent = await collaborationCore.getAgent(agentId);
    const sessionId = agent?.currentSessionId;
    const logical = sessionId ? await store.getLogicalSessionByLegacySessionId(sessionId) : null;
    if (!sessionId || !logical?.activeBinding) {
      const error = new Error("The Corptie Agent is not bound to an active logical Session.");
      error.code = "SESSION_NOT_FOUND";
      error.statusCode = 404;
      throw error;
    }
    return { agent, sessionId, logical };
  }

  async function callWorkspaceDynamicTool(params) {
    const metadata = params.metadata ?? {};
    const operations = getSessionWorkspaceOperations();
    if (params.tool === "corptie_list_workspaces") {
      return operations.listWorkspaces(metadata, params.actorId);
    }
    if (params.tool === "corptie_create_worktree") {
      return operations.createWorktree(metadata, params.actorId, params.arguments ?? {});
    }
    if (params.tool === "corptie_switch_workspace") {
      return operations.switchWorkspace(metadata, params.actorId, params.arguments ?? {});
    }
    throw new Error(`Unsupported workspace tool: ${params.tool}`);
  }

  return { workspaceInventory, requireAgentLogicalSession, callWorkspaceDynamicTool };
}
