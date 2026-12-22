import { asyncSome } from "../utils/asyncCollections.mjs";
import { hasUnmergedEntries } from "../utils/gitWorktreeOperationState.mjs";
import { integrationOccupiesWorktree } from "../domain/worktreeIntegrationOccupancy.mjs";
import { inspectFailedStartupDeletion } from "./failedStartupDeletionInspection.mjs";
import { readSessionCleanupReason } from "../domain/sessionActivityPolicy.mjs";
import { maintenancePath } from "../runtime/projectGitTarget.mjs";

// Owns task worktree inspection and reclamation, independent of the HTTP runtime.
export function createTaskWorktreeOperations({ store, gitWorkspaces, repositoryApplicationService, emitEvent }) {
  async function inspectWorkerSessionWorktree(workerSessionId, deletionOperation = null, snapshot = null) {
    const task = snapshot?.task ?? await store.getWorkerSession(workerSessionId);
    if (!task || task.id !== workerSessionId) {
      const error = new Error(`Task not found: ${workerSessionId}`);
      error.code = "TASK_NOT_FOUND";
      error.statusCode = 404;
      throw error;
    }
    if (deletionOperation && deletionOperation.workerSessionId!==workerSessionId)
      return {status:"unavailable", worktree:null, blocker:"TASK_DELETE_SCOPE_INVALID"};
    if (deletionOperation && (!snapshot?.failedStartupOnly || deletionOperation.result?.cleanup?.removalStarted)) {
      try {
        const recovery = await gitWorkspaces.inspectWorkerSessionDeletionRecovery(deletionOperation);
        if (recovery) return recovery;
      } catch (error) {
        return { status: "unavailable", worktree: null, blocker: error.code ?? "WORKTREE_UNAVAILABLE", detail: error.message };
      }
    }
    const sessions = snapshot?.sessions ?? await store.listSessionsByWorkerSession(workerSessionId);
    const session = sessions.find(candidate => candidate.id===task.legacy_session_id) ?? null;
    if (snapshot?.failedStartupOnly) {
      return inspectFailedStartupDeletion({ task, session, store, gitWorkspaces,
        isBusy: candidate => readSessionCleanupReason(store, candidate) });
    }
    const delivery = await store.getWorkerSessionDeliveryBinding?.(workerSessionId);
    if (delivery) {
      let repository;
      try { repository = await gitWorkspaces.workerSessionDeletionStatusForWorktree(delivery.repository_id, delivery.worktree_id, snapshot?.conflictJob, task.project_id); }
      catch (error) { return { status: "unavailable", worktree: null, blocker: error.code ?? "WORKTREE_UNAVAILABLE", detail: error.message }; }
      const worktree = repository.worktrees.find(tree=>tree.worktreeId===delivery.worktree_id);
      if (delivery.worker_session_id!==workerSessionId || repository.repositoryId!==delivery.repository_id)
        return { status:"unavailable", worktree:null, blocker:"TASK_DELETE_SCOPE_INVALID" };
      if (!worktree || worktree.availability !== "available") return { status: "unavailable", worktree, blocker: "WORKTREE_UNAVAILABLE" };
      if (task.parent_logical_session_id && !snapshot?.conflictJob) worktree.deliveryComparison = await gitWorkspaces.workerSessionDeletionDeliveryComparison(workerSessionId, worktree);
      const {foreign, busy, job} = await store.readWorkerSessionWorktreeOccupancy(workerSessionId, delivery.repository_id, worktree.worktreeId);
      const integrationBusy = integrationOccupiesWorktree(job, worktree.worktreeId);
      const operationState = await gitWorkspaces.integrationOperationState?.(worktree.path);
      const conflicts = hasUnmergedEntries(worktree.statusSummary);
      const blocker = worktree.isMain ? "MAIN_WORKTREE" : foreign ? "SHARED_WITH_ACTIVE_TASK"
        : busy ? "SESSION_BUSY" : integrationBusy ? "ACTIVE_WORKTREE_INTEGRATION_JOB"
        : operationState ? "GIT_OPERATION_IN_PROGRESS"
        : conflicts ? "UNRESOLVED_CONFLICTS" : !worktree.branchName ? "WORKTREE_BRANCH_AMBIGUOUS"
        : worktree.dirty ? "UNCOMMITTED_CHANGES"
        : !(worktree.deliveryComparison?.delivered ?? worktree.mergedIntoMain) ? "NOT_MERGED_INTO_MAIN" : null;
      if (!blocker && snapshot?.cleanupPreview) await gitWorkspaces.checkCleanupFiles(worktree.path);
      return { status: "available", repositoryId: delivery.repository_id, sessionId: session?.id ?? null,
        worktree, blocker, integrationJob: integrationBusy ? { id: job.id, status: job.status, phase: job.phase } : null, canReclaim: blocker === null };
    }
    if (!session) {
      if (sessions.length) return { status:"unavailable", worktree:null, blocker:"NO_WORKSPACE_ROUTE" };
      const repositoryId = (await store.getWorkerSessionWorkspaceContext(task))?.repository?.id;
      if (!repositoryId) {
        return { status: "none", sessionId: null, worktree: null, canReclaim: false, blocker: null };
      }
      try {
        const repository = await repositoryApplicationService.requireRepository(repositoryId);
        const knownWorktree = await store.readWorkerSessionStartupWorktree(task.id, repository.id);
        if (!knownWorktree) return { status: "none", sessionId: null, repositoryId: repository.id, worktree: null, canReclaim: false, blocker: null };
        const status = await gitWorkspaces.workerSessionDeletionStatusForWorktree(repository.id, knownWorktree.worktreeId, snapshot?.conflictJob, task.project_id);
        const worktree = status.worktrees.find(tree=>tree.worktreeId===knownWorktree.worktreeId);
        if (!worktree || status.repositoryId!==repositoryId || knownWorktree.repositoryId!==repositoryId)
          return {status:"unavailable", worktree:null, blocker:"WORKTREE_UNAVAILABLE"};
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
    if (session.workerSessionId!==workerSessionId || session.projectId!==task.project_id
      || logical && (logical.logicalSessionId!==workerSessionId || logical.legacySessionId!==session.id
        || logical.projectId!==task.project_id))
      return {status:"unavailable", worktree:null, blocker:"NO_WORKSPACE_ROUTE"};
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
      repository = await gitWorkspaces.workerSessionDeletionStatus(logical.logicalSessionId, snapshot?.conflictJob);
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
    if (!worktree || worktree.availability !== "available" || logical.repositoryId && logical.repositoryId!==repository.repositoryId) {
      return { status: "unavailable", sessionId: session.id, worktree, canReclaim: false, blocker: "WORKTREE_UNAVAILABLE" };
    }
    const boundSessions = (await Promise.all(worktree.sessions.map(binding => binding.sessionId ? store.getSession(binding.sessionId) : null))).filter(Boolean);
    const hasBusySession = await asyncSome(boundSessions, candidate => readSessionCleanupReason(store, candidate));
    let blocker = null;
    if (worktree.isMain) blocker = "MAIN_WORKTREE";
    else if (hasBusySession) blocker = "SESSION_BUSY";
    else if (boundSessions.length!==worktree.sessions.length || boundSessions.some(candidate => candidate.workerSessionId !== workerSessionId)) blocker = "SHARED_WITH_ACTIVE_TASK";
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

  function scopeError() {
    return Object.assign(new Error("工作区与所选任务会话的绑定已变化。"), {code:"TASK_DELETE_SCOPE_INVALID",statusCode:409});
  }

  async function ownedRoutes(workerSessionId, worktree, target) {
    const ids = [];
    for (const item of worktree.sessions ?? []) {
      const route = item.logicalSessionId && await store.getLogicalSession(item.logicalSessionId);
      if (!route || !item.sessionId || route.logicalSessionId!==item.logicalSessionId || route.legacySessionId!==item.sessionId
        || route.activeWorkspaceId!==worktree.worktreeId || target && !target.sessionIds?.includes(item.sessionId)
        || (await store.getSession(item.sessionId))?.workerSessionId!==workerSessionId) throw scopeError();
      ids.push(item.logicalSessionId);
    }
    return ids;
  }

  async function removeWorkerSessionDeletionWorktree({ workerSessionId, inspection, force, operationId, target }) {
    if (!workerSessionId || target && target.workerSessionId!==workerSessionId || !inspection?.worktree && !target?.worktreeId) throw scopeError();
    const worktree = inspection?.worktree ?? { worktreeId: target.worktreeId, sessions: [] };
    const repositoryId = inspection?.repositoryId ?? target?.repositoryId;
    if (!repositoryId || target && (target.worktreeId!==worktree.worktreeId || target.repositoryId!==repositoryId
        || inspection?.worktree && ((worktree.canonicalPath || worktree.path || null)!==(target.path ?? null)
          || (worktree.branchName ?? null)!==(target.branchName ?? null)))) throw scopeError();
    const binding = worktree.projectGitBinding ?? target?.projectGitBinding;
    const workingDirectory = binding ? await maintenancePath(store, binding)
      : (await repositoryApplicationService.requireRepository(repositoryId)).mainPath;
    const logicalSessionIds = await ownedRoutes(workerSessionId,worktree,target);
    if (!force && !inspection?.pendingCleanup && !target?.directoryIdentity && worktree.path)
      await gitWorkspaces.checkCleanupFiles(worktree.path);
    const cleanup = await gitWorkspaces.removeWorktreeForRepository({
      repositoryId,
      workingDirectory,
      ...(binding ? { projectGitBinding: binding } : {}),
      sourceWorktreeId: worktree.worktreeId,
      ignoreLogicalSessionIds: logicalSessionIds,
      deleteBranch: true,
      safeOnly: force !== true,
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

  async function reclaimWorkerSessionWorktree(workerSessionId) {
    const inspection = await inspectWorkerSessionWorktree(workerSessionId);
    if (!inspection.canReclaim || !inspection.worktree || !inspection.sessionId) {
      const error = new Error("This Worktree is not safe to reclaim yet.");
      error.code = inspection.blocker ?? "WORKTREE_NOT_RECLAIMABLE";
      error.statusCode = 409;
      throw error;
    }
    const logical = await store.getLogicalSessionByLegacySessionId(inspection.sessionId);
    if (logical?.logicalSessionId!==workerSessionId || logical.activeWorkspaceId!==inspection.worktree.worktreeId) throw scopeError();
    const logicalSessionIds = await ownedRoutes(workerSessionId,inspection.worktree);
    if (inspection.worktree.path) await gitWorkspaces.checkCleanupFiles(inspection.worktree.path);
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
      workerSessionId,
      sourceWorktreeId: inspection.worktree.worktreeId,
      logicalSessionIds,
      cleanup
    });
    return {
      ...(await inspectWorkerSessionWorktree(workerSessionId)),
      cleanup
    };
  }

  return { inspectWorkerSessionWorktree, removeWorkerSessionDeletionWorktree, reclaimWorkerSessionWorktree };
}
