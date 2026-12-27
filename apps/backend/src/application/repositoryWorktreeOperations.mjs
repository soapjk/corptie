import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";

// Coordinates explicitly requested repository worktree operations.
// Dependencies are repository/session services, never concrete Provider adapters.
export function createRepositoryWorktreeOperations({
  store, deleteSession, gitWorkspaces, projectToolsets,
  resolveRepositoryCommitProtection, commitMessageForRepositoryWorktree,
  rebuildAndRestartRepositoryService, emitEvent
}) {
  async function deleteWorktreeSessions(source, reason) {
    // Freeze the whole selection with its workspace checks in one transaction.
    const ids = await store.retireRepositoryWorktreeSessions(source.worktreeId, source.sessions, reason);
    for (const id of ids) await deleteSession(id, { source: reason });
    return ids;
  }

  async function completeRepositoryWorktree(sessionId, sourceWorktreeId, input = {}) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.isMain || source.isProjectMaintenance || source.worktreeId === before.mainWorktreeId) throw new Error("The selected repository worktree cannot be completed.");
    if (input.deleteSessions !== true && source.sessions.length > 0) {
      throw new Error("Completing this worktree requires confirmation to delete its associated Sessions.");
    }
    for (const binding of source.sessions) {
      const session = binding.sessionId
        ? await store.getSession(binding.sessionId)
        : null;
      if (sessionHasActiveRun(session)) {
        const error = new Error(`Session ${session.title || binding.sessionId} is busy. Wait for it before completing the worktree.`);
        error.code = "SESSION_BUSY";
        throw error;
      }
    }
    const toolset = await projectToolsets.inspect(logical.activeBinding.boundCwd);
    if (input.restartService !== false && !toolset.configured) {
      throw new Error("Configure the Corptie Scripts Tools Set before completing and restarting this worktree.");
    }
    await resolveRepositoryCommitProtection(source, input);
    const commitMessage = await commitMessageForRepositoryWorktree(source, input.commitMessage, sessionId);
    const merge = await gitWorkspaces.mergeWorktreeIntoMain({
      logicalSessionId: logical.logicalSessionId,
      ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
      sourceWorktreeId,
      commitMessage,
      synchronizeSource: false
    });
    const logicalSessionIds = source.sessions.map((item) => item.logicalSessionId);
    const cleanup = await gitWorkspaces.removeMergedWorktree({
      logicalSessionId: logical.logicalSessionId,
      ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
      sourceWorktreeId,
      ignoreLogicalSessionIds: logicalSessionIds,
      safeOnly: true,
      deleteBranch: input.deleteBranch !== false
    });
    const deletedSessionIds = await deleteWorktreeSessions(source, "worktreeCompleted");
    let restart = null;
    if (input.restartService !== false) {
      restart = await rebuildAndRestartRepositoryService(before.mainPath, before.projectGitBinding ? before.mainPath : undefined);
    }
    emitEvent("RepositoryWorktreeCompleted", {
      repositoryId: before.repositoryId,
      sourceWorktreeId,
      merge,
      cleanup,
      deletedSessionIds,
      restart
    });
    return { merge, cleanup, deletedSessionIds, restart };
  }

  async function operateRepositoryWorktree(sessionId, sourceWorktreeId, input = {}) {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) throw new Error("The Session no longer has an active workspace route.");
    const operations = {
      mergeIntoMain: input.mergeIntoMain === true,
      synchronizeWithMain: input.synchronizeWithMain === true,
      deleteWorktree: input.deleteWorktree === true,
      deleteSessions: input.deleteSessions === true,
      restartService: input.restartService === true
    };
    if (!Object.values(operations).some(Boolean)) {
      throw new Error("Select at least one worktree operation.");
    }
    if (operations.deleteWorktree && (operations.mergeIntoMain || operations.synchronizeWithMain)) {
      throw new Error("Deleting a worktree cannot be combined with merging or synchronizing it.");
    }

    const before = await gitWorkspaces.repositoryStatus(logical.logicalSessionId);
    const source = before.worktrees.find((worktree) => worktree.worktreeId === sourceWorktreeId);
    if (!source || source.isMain || source.isProjectMaintenance || source.worktreeId === before.mainWorktreeId || source.availability !== "available") {
      throw new Error("The selected repository worktree is unavailable.");
    }
    if (operations.deleteWorktree && source.sessions.length > 0 && !operations.deleteSessions) {
      throw new Error("Delete the associated Sessions before deleting this worktree.");
    }
    if (operations.deleteSessions) {
      for (const binding of source.sessions) {
        const session = binding.sessionId
          ? await store.getSession(binding.sessionId)
          : null;
        if (sessionHasActiveRun(session)) {
          const error = new Error(`Session ${session?.title || binding.sessionId} is busy. Wait for it before deleting associated Sessions.`);
          error.code = "SESSION_BUSY";
          throw error;
        }
      }
    }
    if (operations.restartService) {
      const toolset = await projectToolsets.inspect(before.mainPath);
      if (!toolset.configured) {
        throw new Error("Configure the Corptie Scripts Tools Set before restarting the service.");
      }
    }

    let merge = null;
    if (operations.mergeIntoMain) {
      await resolveRepositoryCommitProtection(source, input);
      const commitMessage = await commitMessageForRepositoryWorktree(source, input.commitMessage, sessionId);
      merge = await gitWorkspaces.mergeWorktreeIntoMain({
        logicalSessionId: logical.logicalSessionId,
        ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
        sourceWorktreeId,
        commitMessage,
        synchronizeSource: false
      });
    }

    let synchronization = null;
    if (operations.synchronizeWithMain) {
      synchronization = await gitWorkspaces.synchronizeWorktreeWithMain({
        logicalSessionId: logical.logicalSessionId,
        ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
        sourceWorktreeId
      });
    }

    const logicalSessionIds = source.sessions.map((item) => item.logicalSessionId);
    let cleanup = null;
    if (operations.deleteWorktree) {
      cleanup = await gitWorkspaces.removeMergedWorktree({
        logicalSessionId: logical.logicalSessionId,
        ...(before.projectGitBinding ? { projectGitBinding: before.projectGitBinding } : {}),
        sourceWorktreeId,
        ignoreLogicalSessionIds: operations.deleteSessions ? logicalSessionIds : [],
        deleteBranch: true,
        forceDeleteUnmerged: input.forceDeleteUnmerged === true,
        acknowledgeIrrecoverable: input.acknowledgeIrrecoverable === true,
      });
    }

    const deletedSessionIds = operations.deleteSessions
      ? await deleteWorktreeSessions(source, "worktreeOperation") : [];
    let restart = null;
    if (operations.restartService) {
      restart = await rebuildAndRestartRepositoryService(before.mainPath, before.projectGitBinding ? before.mainPath : undefined);
    }
    emitEvent("RepositoryWorktreeOperated", {
      repositoryId: before.repositoryId,
      sourceWorktreeId,
      operations,
      merge,
      synchronization,
      cleanup,
      deletedSessionIds,
      restart
    });
    return { operations, merge, synchronization, cleanup, deletedSessionIds, restart };
  }

  return { completeRepositoryWorktree, operateRepositoryWorktree };
}
