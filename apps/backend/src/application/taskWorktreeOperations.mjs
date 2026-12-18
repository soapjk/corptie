import { asyncSome } from "../utils/asyncCollections.mjs";
import { hasUnmergedEntries } from "../utils/gitWorktreeOperationState.mjs";
import { integrationOccupiesWorktree } from "../domain/worktreeIntegrationOccupancy.mjs";
import { inspectFailedStartupDeletion } from "./failedStartupDeletionInspection.mjs";
import { readSessionCleanupReason } from "../domain/sessionActivityPolicy.mjs";
import { maintenancePath } from "../runtime/projectGitTarget.mjs";

// Owns task worktree inspection and reclamation, independent of the HTTP runtime.
export function createTaskWorktreeOperations({ store, gitWorkspaces, repositoryApplicationService, emitEvent }) {
  function completedTaskStatus(status) {
    return ["done", "complete", "completed"].includes(String(status ?? ""));
  }

  async function inspectTaskWorktree(taskId, deletionOperation = null, snapshot = null) {
    const task = snapshot?.task ?? await store.getTask(taskId);
    if (!task) {
      const error = new Error(`Task not found: ${taskId}`);
      error.code = "TASK_NOT_FOUND";
      error.statusCode = 404;
      throw error;
    }
    if (deletionOperation && (!snapshot?.failedStartupOnly || deletionOperation.result?.cleanup?.removalStarted)) {
      try {
        const recovery = await gitWorkspaces.inspectTaskDeletionRecovery(deletionOperation);
        if (recovery) return recovery;
      } catch (error) {
        return { status: "unavailable", worktree: null, blocker: error.code ?? "WORKTREE_UNAVAILABLE", detail: error.message };
      }
    }
    const sessions = snapshot?.sessions ?? await store.listSessionsByTask(taskId);
    if (snapshot?.failedStartupOnly) {
      return inspectFailedStartupDeletion({ task, session: sessions.at(-1), store, gitWorkspaces,
        isBusy: candidate => readSessionCleanupReason(store, candidate) });
    }
    const delivery = await store.getTaskDeliveryBinding?.(taskId);
    if (delivery) {
      let repository;
      try { repository = await gitWorkspaces.taskDeletionStatusForWorktree(delivery.repository_id, delivery.worktree_id, snapshot?.conflictJob, task.project_id); }
      catch (error) { return { status: "unavailable", worktree: null, blocker: error.code ?? "WORKTREE_UNAVAILABLE", detail: error.message }; }
      const worktree = repository.worktrees[0];
      if (!worktree || worktree.availability !== "available") return { status: "unavailable", worktree, blocker: "WORKTREE_UNAVAILABLE" };
      if (task.parent_task_id && !snapshot?.conflictJob) worktree.deliveryComparison = await gitWorkspaces.taskDeletionDeliveryComparison(taskId, worktree);
      const {foreign, busy, job} = await store.readTaskWorktreeOccupancy(taskId, delivery.repository_id, worktree.worktreeId);
      const integrationBusy = integrationOccupiesWorktree(job, worktree.worktreeId);
      const operationState = await gitWorkspaces.integrationOperationState?.(worktree.path);
      const conflicts = hasUnmergedEntries(worktree.statusSummary);
      const blocker = worktree.isMain ? "MAIN_WORKTREE" : foreign ? "SHARED_WITH_ACTIVE_TASK"
        : busy ? "SESSION_BUSY" : integrationBusy ? "ACTIVE_WORKTREE_INTEGRATION_JOB"
        : operationState ? "GIT_OPERATION_IN_PROGRESS"
        : conflicts ? "UNRESOLVED_CONFLICTS" : !worktree.branchName ? "WORKTREE_BRANCH_AMBIGUOUS"
        : !completedTaskStatus(task.lifecycle_state) ? "TASK_NOT_COMPLETED" : worktree.dirty ? "UNCOMMITTED_CHANGES"
        : !(worktree.deliveryComparison?.delivered ?? worktree.mergedIntoMain) ? "NOT_MERGED_INTO_MAIN" : null;
      return { status: "available", repositoryId: delivery.repository_id, sessionId: sessions.at(-1)?.id ?? null,
        worktree, blocker, integrationJob: integrationBusy ? { id: job.id, status: job.status, phase: job.phase } : null, canReclaim: blocker === null };
    }
    const session = sessions.find((candidate) => candidate.id === task.current_session_id)
      ?? sessions.at(-1)
      ?? null;
    if (!session) {
      const repositoryId = (await store.getTaskWorkspaceContext(task))?.repository?.id;
      if (!repositoryId) {
        return { status: "none", sessionId: null, worktree: null, canReclaim: false, blocker: null };
      }
      try {
        const repository = await repositoryApplicationService.requireRepository(repositoryId);
        const recorded = await store.readTaskStartupWorktree(task.id, repository.id);
        const knownWorktree = recorded ?? (await store.listGitWorktrees(repository.id)).find(row =>
          !row.isMain && row.branchName === `task/${String(task.id).split(":").at(-1)}`);
        if (!knownWorktree) return { status: "none", sessionId: null, repositoryId: repository.id, worktree: null, canReclaim: false, blocker: null };
        const status = await gitWorkspaces.taskDeletionStatusForWorktree(repository.id, knownWorktree.worktreeId, snapshot?.conflictJob, task.project_id);
        const worktree = status.worktrees[0] ?? null;
        if (!worktree) return { status: "none", sessionId: null, repositoryId: status.repositoryId, worktree: null, canReclaim: false, blocker: null };
        return {
          status: worktree.availability === "available" ? "available" : "unavailable",
          sessionId: null,
          repositoryId: status.repositoryId,
          worktree,
          canReclaim: false,
          blocker: worktree.availability === "available"
            ? (worktree.isMain ? "MAIN_WORKTREE" : (worktree.dirty ? "UNCOMMITTED_CHANGES" : (worktree.mergedIntoMain === true ? null : "NOT_MERGED_INTO_MAIN")))
            : "WORKTREE_UNAVAILABLE"
        };
      } catch (error) {
        return { status: "unavailable", sessionId: null, worktree: null, canReclaim: false, blocker: "WORKTREE_UNAVAILABLE", detail: error.message };
      }
    }
    const logical = await store.getLogicalSessionByLegacySessionId(session.id);
    if (!logical?.activeBinding) {
      return inspectFailedStartupDeletion({ task, session, store, gitWorkspaces, isBusy: candidate => readSessionCleanupReason(store, candidate) });
    }
    if (!logical.activeWorkspaceId) {
      return {
        status: session.rawStatus?.workspaceRetired ? "retired" : "none",
        sessionId: session.id,
        worktree: null,
        canReclaim: false,
        blocker: null,
        retiredWorkspace: session.rawStatus?.workspaceRetired ?? null
      };
    }
    let repository;
    try {
      repository = await gitWorkspaces.taskDeletionStatus(logical.logicalSessionId, snapshot?.conflictJob);
    } catch (error) {
      return {
        status: "unavailable",
        sessionId: session.id,
        worktree: null,
        canReclaim: false,
        blocker: "WORKTREE_UNAVAILABLE",
        detail: error.message
      };
    }
    const worktree = repository.worktrees.find((candidate) => candidate.worktreeId === logical.activeWorkspaceId) ?? null;
    if (!worktree || worktree.availability !== "available") {
      return { status: "unavailable", sessionId: session.id, worktree, canReclaim: false, blocker: "WORKTREE_UNAVAILABLE" };
    }
    const boundSessions = (await Promise.all(worktree.sessions.map(binding => binding.sessionId ? store.getSession(binding.sessionId) : null))).filter(Boolean);
    const hasBusySession = await asyncSome(boundSessions, candidate => readSessionCleanupReason(store, candidate));
    let blocker = null;
    if (worktree.isMain) blocker = "MAIN_WORKTREE";
    else if (hasBusySession) blocker = "SESSION_BUSY";
    else if (boundSessions.some(candidate => candidate.taskId !== taskId)) blocker = "SHARED_WITH_ACTIVE_TASK";
    else if (!completedTaskStatus(task.lifecycle_state)) blocker = "TASK_NOT_COMPLETED";
    else if (worktree.dirty) blocker = "UNCOMMITTED_CHANGES";
    else if (worktree.mergedIntoMain !== true) blocker = "NOT_MERGED_INTO_MAIN";
    else if (worktree.pendingIntegration) blocker = "INTEGRATION_PENDING";
    return {
      status: "available",
      sessionId: session.id,
      repositoryId: repository.repositoryId,
      worktree,
      canReclaim: blocker == null,
      blocker
    };
  }

  async function removeTaskDeletionWorktree({ taskId, inspection, force, operationId, target }) {
    const worktree = inspection?.worktree ?? { worktreeId: target.worktreeId, sessions: [] };
    const repositoryId = inspection?.repositoryId ?? target.repositoryId;
    const binding = worktree.projectGitBinding ?? target?.projectGitBinding;
    const workingDirectory = binding ? await maintenancePath(store, binding)
      : (await repositoryApplicationService.requireRepository(repositoryId)).mainPath;
    const logicalSessionIds = [];
    for (const item of worktree.sessions ?? []) {
      if (!taskId || (await store.getSession(item.sessionId))?.taskId === taskId) logicalSessionIds.push(item.logicalSessionId);
    }
    const cleanup = await gitWorkspaces.removeWorktreeForRepository({
      repositoryId,
      workingDirectory,
      ...(binding ? { projectGitBinding: binding } : {}),
      sourceWorktreeId: worktree.worktreeId,
      ignoreLogicalSessionIds: logicalSessionIds,
      deleteBranch: true,
      forceDeleteUnmerged: force,
      acknowledgeIrrecoverable: force,
      ...(operationId ? { taskDeletionOperationId: operationId } : {})
    });
    for (const logicalSessionId of logicalSessionIds) {
      const route = await store.getLogicalSession(logicalSessionId);
      if (route?.activeWorkspaceId === worktree.worktreeId) {
        await store.retireLogicalSessionWorkspace(logicalSessionId, worktree.worktreeId);
      }
    }
    return cleanup;
  }

  async function reclaimTaskWorktree(taskId) {
    const inspection = await inspectTaskWorktree(taskId);
    if (!inspection.canReclaim || !inspection.worktree || !inspection.sessionId) {
      const error = new Error("This Worktree is not safe to reclaim yet.");
      error.code = inspection.blocker ?? "WORKTREE_NOT_RECLAIMABLE";
      error.statusCode = 409;
      throw error;
    }
    const logical = await store.getLogicalSessionByLegacySessionId(inspection.sessionId);
    const logicalSessionIds = inspection.worktree.sessions.map((item) => item.logicalSessionId);
    const cleanup = await gitWorkspaces.removeMergedWorktree({
      logicalSessionId: logical.logicalSessionId,
      sourceWorktreeId: inspection.worktree.worktreeId,
      ...(inspection.worktree.projectGitBinding ? { projectGitBinding: inspection.worktree.projectGitBinding } : {}),
      ignoreLogicalSessionIds: logicalSessionIds,
      deleteBranch: true
    });
    for (const logicalSessionId of logicalSessionIds) {
      await store.retireLogicalSessionWorkspace(logicalSessionId, inspection.worktree.worktreeId);
    }
    emitEvent("TaskWorktreeReclaimed", {
      taskId,
      sourceWorktreeId: inspection.worktree.worktreeId,
      logicalSessionIds,
      cleanup
    });
    return {
      ...(await inspectTaskWorktree(taskId)),
      cleanup
    };
  }

  return { inspectTaskWorktree, removeTaskDeletionWorktree, reclaimTaskWorktree };
}
