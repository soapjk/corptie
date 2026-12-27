import { gitWriteBinding } from "../runtime/projectGitTarget.mjs";

// The optional merge and cleanup must finish before the Session is deleted.
export async function deleteSessionWithOptionalMerge(rawId, { mergeWorktree = false, failedStartup = false } = {}, {
  sessionApplicationService, sessionDeletionPlan, mergeSessionWorktreeBeforeDeletion,
  store, gitWorkspaces, supportsMergeBeforeDeletion, deleteFailedStartupSession
}) {
  if (failedStartup) {
    if (mergeWorktree || !deleteFailedStartupSession) throw Object.assign(new Error("无法确认启动状态。"), {
      code: "TASK_DELETE_SCOPE_INVALID", statusCode: 409
    });
    return { ...await deleteFailedStartupSession(rawId), merge: null };
  }
  if (!mergeWorktree) {
    try {
      return { ...await sessionApplicationService.deleteSession(rawId, { source: "http" }), merge: null };
    } catch (error) {
      if (error.code !== "SESSION_NOT_READY" || !deleteFailedStartupSession) throw error;
      return { ...await deleteFailedStartupSession(rawId), merge: null };
    }
  }
  const reference = await sessionApplicationService.referenceFor(rawId);
  let merge = null;
  if (mergeWorktree) {
    if (!supportsMergeBeforeDeletion(reference)) {
      const error = new Error("Worktree merge before deletion is unavailable for this Agent Provider.");
      error.code = "CAPABILITY_UNSUPPORTED";
      throw error;
    }
    const plan = await sessionDeletionPlan(reference.sessionId);
    if (!plan.requiresWorktreeMerge) {
      throw new Error("The Session is no longer bound to a mergeable worktree.");
    }
    merge = await gitWriteBinding.run(plan.projectGitBinding, () => mergeSessionWorktreeBeforeDeletion(reference.sessionId, plan));
    const logical = await store.getLogicalSessionByLegacySessionId(reference.sessionId);
    if (logical && merge?.sourceWorktreeId) {
      const otherBindings = (await store.listLogicalSessionsByWorkspaceId(merge.sourceWorktreeId))
        .filter((item) => item.logicalSessionId !== logical.logicalSessionId);
      merge.cleanup = otherBindings.length > 0
        ? { removed: false, reason: "sharedWorktree", remainingSessionCount: otherBindings.length }
        : await gitWorkspaces.removeMergedWorktree({
            logicalSessionId: logical.logicalSessionId,
            sourceWorktreeId: merge.sourceWorktreeId,
            ...(plan.projectGitBinding ? { projectGitBinding: plan.projectGitBinding } : {}),
            ignoreLogicalSessionIds: [logical.logicalSessionId],
            safeOnly: true,
            deleteBranch: true
          });
    }
  }
  const result = await sessionApplicationService.deleteSession(rawId, { source: "http" });
  return { ...result, merge };
}
