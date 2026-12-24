import { handleEntityHttpRequest } from "./entityHttpApi.mjs";

// Domain route composition; global request guards and ordering stay in rootRouter.
export function createEntityHttpRoutes({
  readSettings, projectService, repositoryApplicationService, hubService, collaborationRouter, memoryExtractor, memoryRecallService,
  memoryLifecycleService, assistantService, projectSessionStartApplicationService,
  agentProviderRegistry, launchAgentSession, projectDiscussionService, ensureProjectChatSession, projectInitializationService,
  requestedProviderId, createSessionThroughApplication, backgroundAgentService,
  skillRegistryService, inspectWorkerSessionWorktree, reclaimWorkerSessionWorktree, taskDeletionService,
  restartWorkerSessionForEntityRoutes, setWorkerSessionArchivedForEntityRoutes, taskExecutionOrchestrator,
  childDeliveryApprovalService, sessionTitleReservations, emitEvent
}) {
  return function handleEntityRoutes({ request, response, url, sessionAPI }) {
    return handleEntityHttpRequest({
    sessionAPI,
    request,
    response,
    url,
    projectService, repositoryApplicationService, readSettings,
    projectGit: (...args) => projectInitializationService.git.handle(...args),
    createProject: (input, options) => projectInitializationService.createForClient(input, options),
    projectLocalState: (projectId, options) => projectInitializationService.localState(projectId, options),
    hubService,
    router: collaborationRouter,
    memoryExtractor,
    memoryRecallService,
    memoryLifecycleService,
    assistantService,
    startProjectSession: (input) => projectSessionStartApplicationService.start(input),
    defaultSessionProviderId: agentProviderRegistry.defaultProviderId,
    getWorkerSessionStartup: (input) => projectSessionStartApplicationService.getReceipt(input),
    sessionStartupRecovery: (input, retry) => retry
      ? projectSessionStartApplicationService.retryWorkerSessionStartup(input) : projectSessionStartApplicationService.workerSessionStartup(input),
    getSessionStartupBinding: (logicalSessionId) => projectSessionStartApplicationService.getSessionBinding(logicalSessionId),
    launchAgentSession,
    projectDiscussionService,
    ensureProjectChatSession,
    createSession: (input) => {
      const providerId = requestedProviderId(input.providerId ?? input.agent);
      return createSessionThroughApplication(providerId, input, { source: "http" });
    },
    backgroundAgentService,
    skillRegistryService,
    inspectWorkerSessionWorktree,
    reclaimWorkerSessionWorktree,
    sessionCleanup: taskDeletionService?.quick,
    inspectWorkerSessionDeletion: (workerSessionId, actor) => taskDeletionService.review(workerSessionId, actor),
    deleteWorkerSessionSafely: (workerSessionId, input, actor) => taskDeletionService.request(workerSessionId, input, actor),
    deleteFailedStartupSession: (...args) => taskDeletionService.deleteFailedStartupSession(...args),
    getWorkerSessionDeletionOperation: (operationId) => taskDeletionService.getOperation(operationId),
    restartWorkerSession: restartWorkerSessionForEntityRoutes,
    setWorkerSessionArchived: setWorkerSessionArchivedForEntityRoutes,
    restoreWorkerSessionExecution: (workerSessionId) => taskExecutionOrchestrator.restore(workerSessionId),
    childDeliveryApprovalService,
    resolveAgentAvailability: (agent) => {
      return { status: "available", reason: null };
    },
    suggestAgentSessionTitle: (agent) => sessionTitleReservations.availableAgentTitle(agent.name),
    observeWorkerSessionPerformance: (measurement) => {
      console.info(`[task-performance] ${JSON.stringify(measurement)}`);
    },
    observeFormAssistPerformance: (measurement) => {
      console.info(`[form-assist-performance] ${JSON.stringify(measurement)}`);
    },
    onEntityChanged: (type, payload) => emitEvent(type, payload)
  });
  };
}
