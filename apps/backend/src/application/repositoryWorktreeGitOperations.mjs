import { resolveRepositoryWorktreeCommitMessage } from "../runtime/repositoryCommitMessage.mjs";

export function createRepositoryWorktreeGitOperations({
  store, gitWorkspaces, gitCommitProtection, projectToolsets,
  generateSessionCommitMessage, generateUnownedWorktreeCommitMessage,
  rebuildAndRestartRepositoryService, repositoryWorktreeStatus
}) {
  async function commitMessageForRepositoryWorktree(worktree, requestedMessage, requestingSessionId) {
    return resolveRepositoryWorktreeCommitMessage({
      worktree,
      requestedMessage,
      requestingSessionId,
      generateForSession: generateSessionCommitMessage,
      generateForUnownedWorktree: generateUnownedWorktreeCommitMessage
    });
  }

  async function resolveRepositoryCommitProtection(worktree, input = {}) {
    if (!worktree.dirty) return null;
    return gitCommitProtection.resolve(worktree.path, {
      decision: input.privateFilesDecision,
      neverRemind: input.neverRemindPrivateFiles === true
    });
  }

  async function mergeRepositoryWorktree(sessionId, sourceWorktreeId, input = {}) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.isMain || source.isProjectMaintenance || source.worktreeId === before.mainWorktreeId) throw new Error("The selected repository worktree is not mergeable.");
    if (input.restartService === true) {
      const toolset = await projectToolsets.inspect(logical.activeBinding.boundCwd);
      if (!toolset.configured) {
        throw new Error("Configure the Corptie Scripts Tools Set before requesting merge and restart.");
      }
    }
    await resolveRepositoryCommitProtection(source, input);
    const commitMessage = await commitMessageForRepositoryWorktree(source, input.commitMessage, sessionId);
    const merge = await gitWorkspaces.mergeWorktreeIntoMain({
      logicalSessionId: logical.logicalSessionId,
      ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
      sourceWorktreeId,
      commitMessage,
      synchronizeSource: true
    });
    let restart = null;
    if (input.restartService === true) {
      restart = before.projectGitBinding
        ? await rebuildAndRestartRepositoryService(before.mainPath, before.mainPath)
        : await rebuildAndRestartRepositoryService(logical.activeBinding.boundCwd);
    }
    const current = await repositoryWorktreeStatus(sessionId);
    return { merge, restart, ...current };
  }

  async function restartRepositoryWorktree(sessionId, sourceWorktreeId) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.availability !== "available") {
      throw new Error("The selected repository worktree is unavailable.");
    }
    const toolset = await projectToolsets.inspect(source.path);
    if (!toolset.configured) {
      throw new Error("Configure the Corptie Scripts Tools Set before restarting from this worktree.");
    }
    const restart = await rebuildAndRestartRepositoryService(source.path, source.path);
    const current = await repositoryWorktreeStatus(sessionId);
    return { restart, ...current };
  }

  async function commitRepositoryWorktree(sessionId, sourceWorktreeId, input = {}) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.availability !== "available") {
      throw new Error("The selected repository worktree is unavailable.");
    }
    if (!source.dirty) throw new Error("The selected worktree has no uncommitted changes.");
    await resolveRepositoryCommitProtection(source, input);
    const commitMessage = await commitMessageForRepositoryWorktree(source, input.commitMessage, sessionId);
    const commit = await gitWorkspaces.commitWorktreeChanges({
      logicalSessionId: logical.logicalSessionId,
      ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
      sourceWorktreeId,
      commitMessage
    });
    const current = await repositoryWorktreeStatus(sessionId);
    return { commit, ...current };
  }

  async function prepareRepositoryWorktreeCommit(sessionId, sourceWorktreeId) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.availability !== "available") {
      throw new Error("The selected repository worktree is unavailable.");
    }
    if (!source.dirty) throw new Error("The selected worktree has no uncommitted changes.");
    return gitCommitProtection.inspect(source.path);
  }

  async function generateRepositoryWorktreeCommitMessage(sessionId, sourceWorktreeId) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.availability !== "available") {
      throw new Error("The selected repository worktree is unavailable.");
    }
    if (!source.dirty) throw new Error("The selected worktree has no uncommitted changes.");
    return {
      commitMessage: await commitMessageForRepositoryWorktree(source, null, sessionId)
    };
  }

  return {
    commitMessageForRepositoryWorktree, resolveRepositoryCommitProtection,
    mergeRepositoryWorktree, restartRepositoryWorktree, commitRepositoryWorktree,
    prepareRepositoryWorktreeCommit, generateRepositoryWorktreeCommitMessage
  };
}
