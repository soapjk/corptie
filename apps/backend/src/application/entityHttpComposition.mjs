import { handleEntityHttpRequest } from "./entityHttpApi.mjs";

// Domain route composition; global request guards and ordering stay in rootRouter.
export function createEntityHttpRoutes({
  readSettings, projectService, repositoryApplicationService, hubService, collaborationRouter, memoryExtractor, memoryRecallService,
  memoryLifecycleService, assistantService, projectSessionStartApplicationService,
  agentProviderRegistry, launchAgentSession, projectDiscussionService, ensureProjectChatSession, projectInitializationService,
  requestedProviderId, createSessionThroughApplication, backgroundAgentService,
  skillRegistryService, inspectTaskWorktree, reclaimTaskWorktree, taskDeletionService,
  restartTaskForEntityRoutes, setTaskArchivedForEntityRoutes, taskExecutionOrchestrator,
  childDeliveryApprovalService, sessionTitleReservations, emitEvent
}) {
  return function handleEntityRoutes({ request, response, url }) {
    return handleEntityHttpRequest({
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
    getTaskStartup: (input) => projectSessionStartApplicationService.getReceipt(input),
    taskStartupRecovery: (input, retry) => retry
      ? projectSessionStartApplicationService.retryTaskStartup(input) : projectSessionStartApplicationService.taskStartup(input),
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
    inspectTaskWorktree,
    reclaimTaskWorktree,
    sessionCleanup: taskDeletionService?.quick,
    inspectTaskDeletion: (taskId, actor) => taskDeletionService.inspect(taskId, actor),
    deleteTaskSafely: (taskId, input, actor) => taskDeletionService.request(taskId, input, actor),
    deleteFailedStartupSession: (...args) => taskDeletionService.deleteFailedStartupSession(...args),
    getTaskDeletionOperation: (operationId) => taskDeletionService.getOperation(operationId),
    restartTask: restartTaskForEntityRoutes,
    setTaskArchived: setTaskArchivedForEntityRoutes,
    restoreTaskExecution: (taskId) => taskExecutionOrchestrator.restore(taskId),
    childDeliveryApprovalService,
    resolveAgentAvailability: (agent) => {
      return { status: "available", reason: null };
    },
    suggestAgentSessionTitle: (agent) => sessionTitleReservations.availableAgentTitle(agent.name),
    observeTaskPerformance: (measurement) => {
      console.info(`[task-performance] ${JSON.stringify(measurement)}`);
    },
    observeFormAssistPerformance: (measurement) => {
      console.info(`[form-assist-performance] ${JSON.stringify(measurement)}`);
    },
    onEntityChanged: (type, payload) => emitEvent(type, payload)
  });
  };
}
