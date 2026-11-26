// Backward-compatible response to clients that still inspect legacy Git command records.
export function createRepositoryGitEffectRecovery({ store, gitWorkspaces }) {
  async function repositoryOwnerForRoute(sessionId) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const status = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    if (!status.repositoryId) throw new Error("The Session has no Git repository route.");
    return `repository:${status.repositoryId}`;
  }

  async function readUnresolvedGitEffects(sessionId) {
    const owner = await repositoryOwnerForRoute(sessionId);
    return { owner, effects: [] };
  }

  async function resolveGitEffect(sessionId) {
    await repositoryOwnerForRoute(sessionId);
    throw Object.assign(new Error("Git command records have been retired. Refresh the worktree to inspect Git."), {
      code: "GIT_EFFECTS_RETIRED", statusCode: 410
    });
  }

  return { readUnresolvedGitEffects, resolveGitEffect };
}
