import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";

export const integrationJobAccepted = 202;

export async function integrationCandidate(worktrees, repositoryId, input) {
  return { candidate: await worktrees.createCandidate(repositoryId, input) };
}

export async function startIntegrationJob(worktrees, repositoryId, input) {
  return { job: await worktrees.startCandidate(repositoryId, input) };
}

// Repository and repository operations are independent of Agent Provider adapters.
export function handleRepositoryWorkspaceHttpRequest({
  request, response, url, repositoryApplicationService, developmentPreview = false,
  repositoryWorktreeIntegrationService, worktreeIntegrationJobService,
  readJson, sendJson, emitEvent, errorStatus, unifiedErrorStatus
}) {
  const repositoryWorkspacesMatch = url.pathname.match(/^\/repositories\/([^/]+)\/workspaces$/);
  const branchesMatch = url.pathname.match(/^\/worktree-management\/repositories\/([^/]+)\/branches$/);
  if (branchesMatch && ["GET", "POST"].includes(request.method)) {
    Promise.resolve().then(async () => {
      const repositoryId = decodeRouteId(branchesMatch[1], "INVALID_REPOSITORY_ID");
      const service = worktreeIntegrationJobService.repositoryBranches;
      if (request.method === "GET") {
        const target = url.searchParams.get("comparisonTarget");
        return target === null ? service.list(repositoryId, { readOnly: developmentPreview }) : service.compareToTarget(repositoryId, target);
      }
      const input = await readJson(request);
      if (input?.action === "delete_merged" && developmentPreview) {
        throw Object.assign(new Error("Local branch cleanup is unavailable in read-only mode."),
          { code: "CAPABILITY_UNAVAILABLE", statusCode: 403 });
      }
      const result = await service.perform(repositoryId, input);
      emitEvent("WorktreeGitOperationChanged", { repositoryId, branch: input.branch, action: input.action });
      return result;
    }).then(result => sendJson(response, 200, result))
      .catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  const diffMatch = url.pathname.match(/^\/worktree-management\/repositories\/([^/]+)\/worktrees\/([^/]+)\/diff$/);
  if (diffMatch && request.method === "GET") {
    Promise.resolve().then(() => worktreeIntegrationJobService.worktreeDiff(
      decodeRouteId(diffMatch[1], "INVALID_REPOSITORY_ID"), decodeRouteId(diffMatch[2], "INVALID_WORKTREE_ID"),
      url.searchParams.get("path")
    )).then(result => sendJson(response, 200, result))
      .catch(error => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  const localStateMatch = url.pathname.match(/^\/worktree-management\/repositories\/([^/]+)\/worktrees\/([^/]+)\/local-state$/);
  if (localStateMatch && ["GET", "POST"].includes(request.method)) {
    Promise.resolve().then(async () => {
      if (request.method === "POST") {
        const input = await readJson(request);
        if (!input || Array.isArray(input) || Object.keys(input).length) throw Object.assign(new Error("Repair accepts no path overrides."), { code: "INVALID_PROJECT_COMMAND", statusCode: 400 });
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
  const repositoryWorkspaceActionMatch = url.pathname.match(
    /^\/repositories\/([^/]+)\/workspaces\/([^/]+)\/actions\/([^/]+)$/
  );
  const repositoryDevelopmentServiceMatch = url.pathname.match(/^\/repositories\/([^/]+)\/development-service$/);
  const repositoryDevelopmentServiceActionMatch = url.pathname.match(
    /^\/repositories\/([^/]+)\/development-service\/actions\/([^/]+)$/
  );
  const repositoryProjectIntegrationsMatch = url.pathname.match(
    /^\/repositories\/([^/]+)\/projects\/([^/]+)\/integrations$/
  );
  const repositoryProjectIntegrationConflictMatch = url.pathname.match(
    /^\/repositories\/([^/]+)\/projects\/([^/]+)\/integrations\/([^/]+)\/conflict-task$/
  );
  const repositoryMatch = url.pathname.match(/^\/repositories\/([^/]+)$/);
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
        .then((input) => integrationCandidate(worktreeIntegrationJobService, repositoryId, input)))
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), worktreeErrorBody(error)));
    return true;
  }
  if (request.method === "POST" && worktreeManagementRepositoryJobsMatch) {
    Promise.resolve()
      .then(() => decodeRouteId(worktreeManagementRepositoryJobsMatch[1], "INVALID_REPOSITORY_ID"))
      .then((repositoryId) => readJson(request)
        .then((input) => startIntegrationJob(worktreeIntegrationJobService, repositoryId, input)))
      .then((result) => sendJson(response, integrationJobAccepted, result))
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
  if (request.method === "GET" && repositoryProjectIntegrationsMatch) {
    const repositoryId = decodeURIComponent(repositoryProjectIntegrationsMatch[1]);
    const projectId = decodeURIComponent(repositoryProjectIntegrationsMatch[2]);
    repositoryWorktreeIntegrationService.status(repositoryId, projectId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "POST" && repositoryProjectIntegrationsMatch) {
    const repositoryId = decodeURIComponent(repositoryProjectIntegrationsMatch[1]);
    const projectId = decodeURIComponent(repositoryProjectIntegrationsMatch[2]);
    repositoryWorktreeIntegrationService.integrateCompleted(repositoryId, projectId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, error.statusCode ?? unifiedErrorStatus(error), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "POST" && repositoryProjectIntegrationConflictMatch) {
    const repositoryId = decodeURIComponent(repositoryProjectIntegrationConflictMatch[1]);
    const projectId = decodeURIComponent(repositoryProjectIntegrationConflictMatch[2]);
    const runId = decodeURIComponent(repositoryProjectIntegrationConflictMatch[3]);
    readJson(request)
      .then((input) => repositoryWorktreeIntegrationService.createConflictWorkerSession(
        repositoryId,
        projectId,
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
  if (request.method === "GET" && repositoryWorkspacesMatch) {
    const repositoryId = decodeURIComponent(repositoryWorkspacesMatch[1]);
    repositoryApplicationService.listWorkspaces(repositoryId, {
      activeWorkspaceId: url.searchParams.get("activeWorkspaceId")
    })
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "POST" && repositoryWorkspaceActionMatch) {
    const repositoryId = decodeURIComponent(repositoryWorkspaceActionMatch[1]);
    const workspaceId = decodeURIComponent(repositoryWorkspaceActionMatch[2]);
    const action = decodeURIComponent(repositoryWorkspaceActionMatch[3]);
    readJson(request)
      .then((input) => repositoryApplicationService.runWorkspaceAction(repositoryId, workspaceId, action, input))
      .then((result) => {
        emitEvent("RepositoryWorkspaceChanged", { repositoryId, workspaceId, action, result });
        sendJson(response, 200, result);
      })
      .catch((error) => sendJson(response, errorStatus(error, unifiedErrorStatus(error)), {
        ...worktreeErrorBody(error),
        unmergedCommitCount: error.unmergedCommitCount,
        branchName: error.branchName
      }));
    return true;
  }
  if (request.method === "GET" && repositoryDevelopmentServiceMatch) {
    const repositoryId = decodeURIComponent(repositoryDevelopmentServiceMatch[1]);
    repositoryApplicationService.readDevelopmentService(repositoryId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, unifiedErrorStatus(error), { error: error.message, code: error.code }));
    return true;
  }
  if (request.method === "POST" && repositoryDevelopmentServiceActionMatch) {
    const repositoryId = decodeURIComponent(repositoryDevelopmentServiceActionMatch[1]);
    const action = decodeURIComponent(repositoryDevelopmentServiceActionMatch[2]);
    readJson(request)
      .then((input) => repositoryApplicationService.runDevelopmentServiceAction(repositoryId, action, input))
      .then((result) => {
        emitEvent("RepositoryDevelopmentServiceChanged", { repositoryId, action, result });
        sendJson(response, action === "initialize" || action === "update" ? 202 : 200, result);
      })
      .catch((error) => sendJson(response, errorStatus(error, unifiedErrorStatus(error)), {
        error: error.message,
        code: error.code
      }));
    return true;
  }
  if (request.method === "GET" && repositoryMatch) {
    const repositoryId = decodeURIComponent(repositoryMatch[1]);
    repositoryApplicationService.readRepository(repositoryId)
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
      ["workerSessionId","parentWorkerSessionId","worktreeId","taskTitle","sessionId","reason","recovery"]
        .filter(key=>typeof error.diagnosis[key]==="string" || error.diagnosis[key]===null)
        .map(key=>[key,error.diagnosis[key]]))} : {}),
    ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
    ...(error.candidate ? { candidate: error.candidate } : {}),
    ...(error.diff ? { diff: error.diff } : {})
  };
}
