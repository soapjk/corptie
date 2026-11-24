// Reads and resolves Git effects that are stuck in an unresolved outcome.
// The Git write fence is repository-scoped (owner = repository:<id>), so the
// session/worktree route is only used to derive the repository owner and to
// prevent resolving an effect that belongs to a different repository.
export function createProjectGitEffectRecovery({ store, gitWorkspaces }) {
  async function repositoryOwnerForRoute(sessionId) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const status = await gitWorkspaces.projectStatus(logical.logicalSessionId);
    if (!status.repositoryId) throw new Error("The Session has no Git repository route.");
    return `repository:${status.repositoryId}`;
  }

  async function readUnresolvedGitEffects(sessionId) {
    const owner = await repositoryOwnerForRoute(sessionId);
    const effects = await store.readUnresolvedGitWorkspaceEffects(owner);
    return { owner, effects };
  }

  async function resolveGitEffect(sessionId, input = {}) {
    const owner = await repositoryOwnerForRoute(sessionId);
    if (typeof input.effectId !== "string" || !input.effectId) {
      throw Object.assign(new Error("GIT_EFFECT_ID_INVALID"), { code: "GIT_EFFECT_ID_INVALID", statusCode: 400 });
    }
    const effect = await store.readGitWorkspaceEffect(input.effectId);
    if (effect.owner !== owner) {
      throw Object.assign(new Error("The Git effect belongs to a different repository."), {
        code: "GIT_EFFECT_OWNER_MISMATCH", statusCode: 409
      });
    }
    const resolved = await store.resolveGitWorkspaceEffect({
      effectId: input.effectId,
      decision: input.decision,
      observedHead: input.observedHead,
      reason: input.reason
    });
    const effects = await store.readUnresolvedGitWorkspaceEffects(owner);
    return { effect: resolved, effects };
  }

  return { readUnresolvedGitEffects, resolveGitEffect };
}
