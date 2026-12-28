import { resolve } from "node:path";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";
import { sameGitBinding } from "../runtime/projectGitTarget.mjs";

export function createRepositoryWorktreeStatusReader({
  store, requireSessionReference, ensureLogicalRouteForProviderSession,
  projectToolsetAuthenticatedSession, projectToolsetStatusForPath,
  projectToolsets, gitWorkspaces, gitHubPushes, readLatestJob = () => null, readAutoFollow = () => ({ enabled: false, status: "off" })
}) {
  async function projectWorkingDirectoryForSession(sessionId) {
    const reference = await requireSessionReference(sessionId);
    const session = reference.metadata.session;
    const logical = reference.logicalSessionId
      ? await store.getLogicalSession(reference.logicalSessionId)
      : await store.getLogicalSessionByLegacySessionId(reference.sessionId);
    const cwd = logical?.activeBinding?.boundCwd ?? session?.external?.cwd ?? session?.cwd;
    if (!cwd) {
      const error = new Error("The Session is not attached to a local repository directory.");
      error.statusCode = 404;
      throw error;
    }
    return cwd;
  }

  async function projectToolsetStatus(sessionId) {
    const cwd = await projectWorkingDirectoryForSession(sessionId);
    const authenticatedSession = await projectToolsetAuthenticatedSession(sessionId);
    return projectToolsetStatusForPath(cwd, { logicalSessionId: authenticatedSession.logicalSessionId });
  }

  async function rebuildAndRestartRepositoryService(workingDirectory, executionRoot = undefined) {
    const result = await projectToolsets.activateLatest(workingDirectory, { executionRoot });
    if (!result.ok) {
      const stageResult = result[result.stage];
      const detail = result.error
        || stageResult?.payload?.error
        || stageResult?.stderr
        || `Repository service ${result.stage || "activation"} failed.`;
      const error = new Error(detail);
      error.code = "PROJECT_SERVICE_ACTIVATION_FAILED";
      error.activation = result;
      throw error;
    }
    return result;
  }

  async function worktreeDetail(sessionId, { forAutoFollow = false } = {}) {
    const reference = await requireSessionReference(sessionId);
    const logical = (reference.logicalSessionId ? await store.getLogicalSession(reference.logicalSessionId) : null)
      ?? await store.getLogicalSessionByLegacySessionId(reference.sessionId);
    // A provider cwd is not proof of a managed Worktree binding. Never guess
    // another tree from the Task title or create a binding just to render UI.
    if (!logical?.repositoryId || !logical.activeWorkspaceId || !logical.activeBinding?.boundCwd) {
      return { attached: false, worktree: null, mainBranch: null };
    }
    let repository;
    try {
      repository = await (gitWorkspaces.sessionDetailInspection ?? gitWorkspaces.repositoryStatus).call(gitWorkspaces, logical.logicalSessionId);
    } catch (error) {
      if (error.code !== "PROJECT_GIT_BINDING_UNAVAILABLE") throw error;
      const projectId = reference.metadata.session.projectId ?? logical.projectId
        ?? await store.getWorktreeProjectId?.(logical.activeWorkspaceId);
      const binding = projectId && await store.getProjectGitBinding?.(projectId);
      if (!binding || binding.repositoryId !== logical.repositoryId) throw error;
      const tree = await store.getGitWorktree(logical.activeWorkspaceId, logical.repositoryId);
      if (!tree) throw error;
      // Show the saved route without presenting cached Git counts as fresh.
      return { attached: true, projectId, repositoryId: logical.repositoryId, projectGitBinding: binding,
        mainWorktreeId: binding.worktreeId, mainBranch: binding.branchName, blockedReason: "WORKTREE_UNAVAILABLE",
        job: null, autoFollow: forAutoFollow ? undefined : await readAutoFollow(tree.worktreeId),
        worktree: { worktreeId: tree.worktreeId, path: tree.canonicalPath || tree.path, branchName: tree.branchName,
          isMain: tree.isMain, availability: "unavailable", hierarchy: null, dirty: null, changedFiles: [],
          changedFileCount: 0, aheadOfMain: null, behindMain: null, operationState: null, conflictFiles: [] } };
    }
    if (store.readParentDeliveryWorktree) {
      const parent = await store.readParentDeliveryWorktree(logical.activeWorkspaceId);
      if (parent && !repository.worktrees.some(row => row.worktreeId === parent.worktreeId)) {
        const fresh = gitWorkspaces.inspectSyncWorktree
          ? await gitWorkspaces.inspectSyncWorktree({repositoryId:logical.repositoryId,item:parent,allowResume:false})
            .catch(() => ({ ...parent, availability: "unavailable" }))
          : parent;
        repository = { ...repository, worktrees: [...repository.worktrees, fresh] };
      }
      repository=await new TaskWorktreeHierarchyService({store}).decorateInspection({...repository,repositoryId:logical.repositoryId});
    }
    const worktree = repository.worktrees.find(row => row.worktreeId === logical.activeWorkspaceId);
    const main = repository.worktrees.find(row => row.worktreeId === repository.mainWorktreeId);
    const baseline=worktree?.hierarchy?.parentWorktreeId ? repository.worktrees.find(row=>row.worktreeId===worktree.hierarchy.parentWorktreeId) : main;
    if (!worktree) throw Object.assign(new Error("The current Worktree binding is unavailable."), { code: "WORKTREE_NOT_FOUND", statusCode: 409 });
    const busy = reference.metadata.session.status === "running"
      || await store.hasRunningWorktreeSession(worktree.worktreeId);
    const blockedReason = worktree.isMain || worktree.isProjectMaintenance || worktree.worktreeId === repository.mainWorktreeId ? "MAIN_WORKTREE"
      : worktree.availability !== "available" || !baseline || baseline.availability !== "available" ? "WORKTREE_UNAVAILABLE"
      : worktree.operationState || baseline.operationState || worktree.conflictFiles?.length || baseline.conflictFiles?.length ? "GIT_OPERATION_IN_PROGRESS"
      : worktree.isDetached || !worktree.branchName || !baseline.branchName ? "DETACHED_HEAD"
      : busy ? "SESSION_BUSY"
      : null;
    const latest = forAutoFollow ? null : await readLatestJob(logical.repositoryId, worktree.worktreeId);
    const job = ["awaiting_confirmation", "queued", "running", "paused", "failed", "cancellation_requested", "replanning"].includes(latest?.status)
      && sameGitBinding(latest?.plan?.projectGitBinding, repository.projectGitBinding)
      && latest?.plan?.items?.some(item => item.worktreeId === worktree.worktreeId) ? latest : null;
    const session = reference.metadata.session;
    return { attached: true, projectId: session.projectId ?? repository.projectGitBinding?.projectId ?? null,
      ...(repository.projectGitBinding ? { projectGitBinding: repository.projectGitBinding } : {}),
      repositoryId: logical.repositoryId, mainWorktreeId: repository.mainWorktreeId, job,
      autoFollow: forAutoFollow ? undefined : await readAutoFollow(worktree.worktreeId),
      mainBranch: main?.branchName ?? repository.mainBranch ?? null, blockedReason,
      worktree: { worktreeId: worktree.worktreeId, path: worktree.path, branchName: worktree.branchName,
        hierarchy:worktree.hierarchy ?? null,
        isMain: worktree.isMain, availability: worktree.availability, dirty: worktree.dirty ?? null,
        changedFiles: (worktree.changedFiles ?? []).slice(0, 20), changedFileCount: worktree.changedFiles?.length ?? 0,
        aheadOfMain: worktree.aheadOfMain ?? null,
        behindMain: worktree.behindMain ?? null, operationState: worktree.operationState ?? null,
        conflictFiles: (worktree.conflictFiles ?? []).slice(0, 100) } };
  }

  async function repositoryWorktreeStatus(sessionId, options = {}) {
    if (options.detailCard) return worktreeDetail(sessionId);
    const reference = await requireSessionReference(sessionId);
    const session = reference.metadata.session;
    const logical = (reference.logicalSessionId ? await store.getLogicalSession(reference.logicalSessionId) : null)
      ?? await store.getLogicalSessionByLegacySessionId(reference.sessionId)
      ?? await ensureLogicalRouteForProviderSession(session, reference.providerId);
    const cwd = await projectWorkingDirectoryForSession(sessionId);
    const [repository, runtime, gitHubPush] = await Promise.all([
      gitWorkspaces.repositoryStatus(logical.logicalSessionId),
      projectToolsetStatus(sessionId),
      gitHubPushes.status({ workingDirectory: cwd })
    ]);
    const activeWorkspacePath = resolve(cwd);
    repository.worktrees = await Promise.all(repository.worktrees.map(async (worktree) => {
      const isActiveWorkspace = worktree.availability === "available"
        && resolve(worktree.path) === activeWorkspacePath;
      const workspaceWithPushStatus = isActiveWorkspace ? { ...worktree, gitHubPush } : worktree;
      if (worktree.availability !== "available"
        || runtime.service.running !== true
        || runtime.service.verified !== true) {
        return { ...workspaceWithPushStatus, serviceContainsChanges: false };
      }
      const containsCommittedChanges = await gitWorkspaces.revisionContains(
        worktree.path, worktree.headOid, runtime.service.runningRevision
      );
      const sameWorktree = runtime.service.worktreePath
        && resolve(runtime.service.worktreePath) === resolve(worktree.path);
      const containsWorkingChanges = worktree.dirty !== true
        || (sameWorktree && runtime.service.dirty === true);
      return {
        ...workspaceWithPushStatus,
        serviceContainsChanges: containsCommittedChanges && containsWorkingChanges
      };
    }));
    return { inventory: repository, ...runtime, gitHubPush };
  }

  return {
    projectWorkingDirectoryForSession, projectToolsetStatus,
    rebuildAndRestartRepositoryService, repositoryWorktreeStatus, worktreeDetail
  };
}
