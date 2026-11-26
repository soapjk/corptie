import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";

// Project and repository operations are independent of Agent Provider adapters.
export function handleProjectWorkspaceHttpRequest({
  request, response, url, projectApplicationService, developmentPreview = false,
  projectWorktreeIntegrationService, worktreeIntegrationJobService,
  readJson, sendJson, emitEvent, errorStatus, unifiedErrorStatus
}) {
  const projectWorkspacesMatch = url.pathname.match(/^\/projects\/([^/]+)\/workspaces$/);
  const branchesMatch = url.pathname.match(/^\/worktree-management\/repositories\/([^/]+)\/branches$/);
  if (branchesMatch && ["GET", "POST"].includes(request.method)) {
    Promise.resolve().then(async () => {
      const repositoryId = decodeRouteId(branchesMatch[1], "INVALID_REPOSITORY_ID");
      const service = worktreeIntegrationJobService.repositoryBranches;
      if (request.method === "GET") return service.list(repositoryId);
      const input = await readJson(request);
      const result = await service.perform(repositoryId, input);
      emitEvent("WorktreeGitOperationChanged", { repositoryId, branch: input.branch, action: input.action });
      return result;
    }).then(result => sendJson(response, 200, result))
      .catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  const localStateMatch = url.pathname.match(/^\/worktree-management\/repositories\/([^/]+)\/worktrees\/([^/]+)\/local-state$/);
  if (localStateMatch && ["GET", "POST"].includes(request.method)) {
    Promise.resolve().then(async () => {
      if (request.method === "POST") {
        const input = await readJson(request);
        if (!input || Array.isArray(input) || Object.keys(input).length) throw Object.assign(new Error("Repair accepts no path overrides."), { code: "INVALID_WORK_COMMAND", statusCode: 400 });
      }
      return worktreeIntegrationJobService.worktreeLocalState(
        decodeRouteId(localStateMatch[1], "INVALID_REPOSITORY_ID"), decodeRouteId(localStateMatch[2], "INVALID_WORKTREE_ID"),
        { repair: request.method === "POST" });
    }).then(result => sendJson(response, 200, result))
      .catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  const worktreeManagementRepositoryMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)$/
  );
  const worktreeManagementGitHubPushStatusMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/worktrees\/([^/]+)\/github-push-status$/
  );
  const worktreeManagementGitOperationMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/worktrees\/([^/]+)\/git-operation$/
  );
  const worktreeManagementPreflightMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/integration-plans$/
  );
  const worktreeManagementCandidatesMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/integration-candidates$/
  );
  const worktreeManagementRepositoryJobsMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/integration-jobs$/
  );
  const worktreeManagementCleanupMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/cleanup$/
  );
  const worktreeManagementDeleteMatch = url.pathname.match(
    /^\/worktree-management\/repositories\/([^/]+)\/worktrees\/([^/]+)\/delete$/
  );
  const worktreeManagementJobMatch = url.pathname.match(
    /^\/worktree-management\/jobs\/([^/]+)$/
  );
  const worktreeManagementJobActionMatch = url.pathname.match(
    /^\/worktree-management\/jobs\/([^/]+)\/(confirm|retry|cancel|cancel-preview|rollback|resume|decide-collision|resolve-conflict|commit-policy-prepare|commit-policy-decisions|commit-policy-residue)$/
  );
  const projectWorkspaceActionMatch = url.pathname.match(
    /^\/projects\/([^/]+)\/workspaces\/([^/]+)\/actions\/([^/]+)$/
  );
  const projectDevelopmentServiceMatch = url.pathname.match(/^\/projects\/([^/]+)\/development-service$/);
  const projectDevelopmentServiceActionMatch = url.pathname.match(
    /^\/projects\/([^/]+)\/development-service\/actions\/([^/]+)$/
  );
  const projectWorkIntegrationsMatch = url.pathname.match(
    /^\/projects\/([^/]+)\/works\/([^/]+)\/integrations$/
  );
  const projectWorkIntegrationConflictMatch = url.pathname.match(
    /^\/projects\/([^/]+)\/works\/([^/]+)\/integrations\/([^/]+)\/conflict-task$/
  );
  const projectMatch = url.pathname.match(/^\/projects\/([^/]+)$/);
  if (request.method === "GET" && url.pathname === "/worktree-management/repositories") {
    worktreeIntegrationJobService.repositories()
      .then(repositories => sendJson(response, 200, { repositories }))
      .catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "GET" && worktreeManagementRepositoryMatch) {
    const repositoryId = decodeURIComponent(worktreeManagementRepositoryMatch[1]);
    worktreeIntegrationJobService.repository(repositoryId, {
      forceFresh: url.searchParams.get("forceFresh") === "true",
      ...(developmentPreview ? { readOnly: true } : {})
    })
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message, code: error.code
      }));
    return true;
  }
  if (request.method === "GET" && worktreeManagementGitHubPushStatusMatch) {
    const repositoryId = decodeURIComponent(worktreeManagementGitHubPushStatusMatch[1]);
    const worktreeId = decodeURIComponent(worktreeManagementGitHubPushStatusMatch[2]);
    worktreeIntegrationJobService.worktreeGitHubPushStatus(repositoryId, worktreeId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message, code: error.code
      }));
    return true;
  }
  if (request.method === "POST" && worktreeManagementGitOperationMatch) {
    const repositoryId = decodeURIComponent(worktreeManagementGitOperationMatch[1]);
    const worktreeId = decodeURIComponent(worktreeManagementGitOperationMatch[2]);
    readJson(request)
      .then((input) => worktreeIntegrationJobService.handleWorktreeGitOperation(repositoryId, worktreeId, input))
      .then((result) => {
        emitEvent("WorktreeGitOperationChanged", { repositoryId, worktreeId, result });
        sendJson(response, 200, { result });
      })
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message, code: error.code, conflictFiles: error.conflictFiles
      }));
    return true;
  }
  if (request.method === "POST" && worktreeManagementCandidatesMatch) {
    Promise.resolve()
      .then(() => decodeRouteId(worktreeManagementCandidatesMatch[1], "INVALID_REPOSITORY_ID"))
      .then((repositoryId) => readJson(request)
        .then((input) => worktreeIntegrationJobService.createCandidate(repositoryId, input)))
      .then((candidate) => sendJson(response, 200, { candidate }))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  if (request.method === "POST" && worktreeManagementRepositoryJobsMatch) {
    Promise.resolve()
      .then(() => decodeRouteId(worktreeManagementRepositoryJobsMatch[1], "INVALID_REPOSITORY_ID"))
      .then((repositoryId) => readJson(request)
        .then((input) => worktreeIntegrationJobService.startCandidate(repositoryId, input)))
      .then((job) => sendJson(response, 202, { job }))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  if (request.method === "POST" && worktreeManagementPreflightMatch) {
    const repositoryId = decodeURIComponent(worktreeManagementPreflightMatch[1]);
    readJson(request)
      .then((input) => worktreeIntegrationJobService.preflight(repositoryId, input))
      .then((result) => sendJson(response, 201, { job: result }))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  if (request.method === "POST" && worktreeManagementCleanupMatch) {
    const repositoryId = decodeURIComponent(worktreeManagementCleanupMatch[1]);
    readJson(request)
      .then((input) => worktreeIntegrationJobService.cleanupMergedWorktrees(repositoryId, input))
      .then((result) => {
        emitEvent("WorktreeCleanupCompleted", { repositoryId, result });
        sendJson(response, 200, { result });
      })
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message, code: error.code
      }));
    return true;
  }
  if (request.method === "POST" && worktreeManagementDeleteMatch) {
    const repositoryId = decodeURIComponent(worktreeManagementDeleteMatch[1]);
    const worktreeId = decodeURIComponent(worktreeManagementDeleteMatch[2]);
    readJson(request)
      .then((input) => worktreeIntegrationJobService.deleteWorktree(repositoryId, worktreeId, input))
      .then((result) => {
        emitEvent("WorktreeDeleted", { repositoryId, worktreeId, result });
        sendJson(response, 200, { result });
      })
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message, code: error.code
      }));
    return true;
  }
  if (request.method === "GET" && worktreeManagementJobMatch) {
    Promise.resolve()
      .then(() => worktreeIntegrationJobService.get(decodeURIComponent(worktreeManagementJobMatch[1])))
      .then(job => sendJson(response, 200, { job }))
      .catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "POST" && worktreeManagementJobActionMatch) {
    const jobId = decodeURIComponent(worktreeManagementJobActionMatch[1]);
    const action = worktreeManagementJobActionMatch[2];
    const knownActions = new Set([
      "confirm", "cancel", "commit-policy-prepare", "commit-policy-decisions", "commit-policy-residue",
      "decide-collision", "resolve-conflict", "retry", "cancel-preview", "rollback", "resume"
    ]);
    if (!knownActions.has(action)) {
      sendJson(response, 404, { error: `Unknown integration job action: ${action}`, code: "JOB_ACTION_NOT_FOUND" });
      return true;
    }
    readJson(request)
      .then((input) => action === "cancel-preview" ? worktreeIntegrationJobService.prepareRollback(jobId)
        : action === "decide-collision" ? worktreeIntegrationJobService.decideCollision(jobId,input)
        : action === "resume" ? worktreeIntegrationJobService.resumeRollbackReview(jobId)
        : action === "rollback" ? worktreeIntegrationJobService.confirmRollback(jobId, input)
        : action === "confirm"
        ? worktreeIntegrationJobService.confirm(jobId, input)
        : action === "cancel"
          ? worktreeIntegrationJobService.cancel(jobId, input)
          : action === "commit-policy-prepare"
            ? worktreeIntegrationJobService.prepareCommitPolicyResolution(jobId)
          : action === "commit-policy-decisions"
            ? worktreeIntegrationJobService.resolveCommitPolicy(jobId, input)
          : action === "commit-policy-residue"
            ? worktreeIntegrationJobService.resolveCommitPolicyResidue(jobId, input)
          : action === "resolve-conflict"
            ? worktreeIntegrationJobService.resolveConflictWithAgent(jobId)
            : worktreeIntegrationJobService.retry(jobId))
      .then((result) => sendJson(response, 202, action === "cancel-preview" ? result : { job: result }))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  if (request.method === "GET" && projectWorkIntegrationsMatch) {
    const projectId = decodeURIComponent(projectWorkIntegrationsMatch[1]);
    const workId = decodeURIComponent(projectWorkIntegrationsMatch[2]);
    projectWorktreeIntegrationService.status(projectId, workId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "POST" && projectWorkIntegrationsMatch) {
    const projectId = decodeURIComponent(projectWorkIntegrationsMatch[1]);
    const workId = decodeURIComponent(projectWorkIntegrationsMatch[2]);
    projectWorktreeIntegrationService.integrateCompleted(projectId, workId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "POST" && projectWorkIntegrationConflictMatch) {
    const projectId = decodeURIComponent(projectWorkIntegrationConflictMatch[1]);
    const workId = decodeURIComponent(projectWorkIntegrationConflictMatch[2]);
    const runId = decodeURIComponent(projectWorkIntegrationConflictMatch[3]);
    readJson(request)
      .then((input) => projectWorktreeIntegrationService.createConflictTask(
        projectId,
        workId,
        runId,
        input
      ))
      .then((result) => sendJson(response, result.reused ? 200 : 201, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "GET" && projectWorkspacesMatch) {
    const projectId = decodeURIComponent(projectWorkspacesMatch[1]);
    projectApplicationService.listWorkspaces(projectId, {
      activeWorkspaceId: url.searchParams.get("activeWorkspaceId")
    })
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "POST" && projectWorkspaceActionMatch) {
    const projectId = decodeURIComponent(projectWorkspaceActionMatch[1]);
    const workspaceId = decodeURIComponent(projectWorkspaceActionMatch[2]);
    const action = decodeURIComponent(projectWorkspaceActionMatch[3]);
    readJson(request)
      .then((input) => projectApplicationService.runWorkspaceAction(projectId, workspaceId, action, input))
      .then((result) => {
        emitEvent("ProjectWorkspaceChanged", { projectId, workspaceId, action, result });
        sendJson(response, 200, result);
      })
      .catch((error) => sendJson(response, errorStatus(error, unifiedErrorStatus(error)), {
        ...worktreeErrorBody(error),
        unmergedCommitCount: error.unmergedCommitCount,
        branchName: error.branchName
      }));
    return true;
  }
  if (request.method === "GET" && projectDevelopmentServiceMatch) {
    const projectId = decodeURIComponent(projectDevelopmentServiceMatch[1]);
    projectApplicationService.readDevelopmentService(projectId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "POST" && projectDevelopmentServiceActionMatch) {
    const projectId = decodeURIComponent(projectDevelopmentServiceActionMatch[1]);
    const action = decodeURIComponent(projectDevelopmentServiceActionMatch[2]);
    readJson(request)
      .then((input) => projectApplicationService.runDevelopmentServiceAction(projectId, action, input))
      .then((result) => {
        emitEvent("ProjectDevelopmentServiceChanged", { projectId, action, result });
        sendJson(response, action === "initialize" || action === "update" ? 202 : 200, result);
      })
      .catch((error) => sendJson(response, errorStatus(error, unifiedErrorStatus(error)), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "GET" && projectMatch) {
    const projectId = decodeURIComponent(projectMatch[1]);
    projectApplicationService.readProject(projectId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }

  return false;
}

function decodeRouteId(value, code) {
  try {
    return decodeURIComponent(value);
  } catch {
    const error = new Error("The repository identifier is malformed.");
    error.code = code;
    error.statusCode = 400;
    throw error;
  }
}

export function worktreeErrorBody(error) {
  return {
    error: redactInlineSecrets(String(error.message ?? "Worktree operation failed.")),
    code: error.code,
    ...(error.busyContext ? {busyContext:Object.fromEntries(
      ["worktreeId","sessionId","sessionTitle","reason","jobId","status","phase","count"]
        .filter(key=>typeof error.busyContext[key]==="string" || key==="count" && Number.isSafeInteger(error.busyContext[key]) && error.busyContext[key]>0)
        .map(key=>[key,error.busyContext[key]]))} : {}),
    ...(error.commitPolicyBlocker ? {commitPolicyBlocker:error.commitPolicyBlocker} : {}),
    ...(error.commitReviewId ? {commitReviewId:error.commitReviewId} : {}),
    ...(error.diagnosis ? {diagnosis:Object.fromEntries(
      ["taskId","parentTaskId","worktreeId","taskTitle","sessionId","reason","recovery"]
        .filter(key=>typeof error.diagnosis[key]==="string" || error.diagnosis[key]===null)
        .map(key=>[key,error.diagnosis[key]]))} : {}),
    ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
    ...(error.candidate ? { candidate: error.candidate } : {}),
    ...(error.diff ? { diff: error.diff } : {})
  };
}
