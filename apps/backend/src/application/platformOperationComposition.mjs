import { PlatformOperationService } from "./platformOperationService.mjs";
import { createTaskAndSession } from "./taskCreationApplicationService.mjs";
import { ProjectBranchService } from "./projectBranchService.mjs";
import { ProjectBranchPortService } from "./projectBranchPortService.mjs";
import { ProjectInitializationService } from "./projectInitializationService.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";

export function createProjectInitializationComposition({
  store, projectService, sessionApplicationService, projectDiscussionService, agentProviderRegistry, getDefaultProviderId, worktreesRoot, transitionRuntime
}) {
  const initialization = new ProjectInitializationService({
    store, worktreesRoot, projectService, discussionService: projectDiscussionService,
    resolveProviderId: requested => {
      const providerId = requested ?? getDefaultProviderId();
      return agentProviderRegistry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE)
        && agentProviderRegistry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE) ? providerId : null;
    },
    deleteSession: async sessionId => {
      // Initialization opens an empty Project Chat, never an executing prompt.
      // Use the shared unusable-Session cleanup so an offline Provider cannot
      // keep a failed Project's local resource graph alive.
      if (await store.hasUnsettledSessionRuntimeWork(sessionId)) throw Object.assign(new Error("Project Chat began execution during initialization."), { code: "PROJECT_CHAT_ROLLBACK_BUSY" });
      return sessionApplicationService.deleteUnusableSession(sessionId, { source: "project-initialization-rollback" });
    }
  });
  initialization.git = new ProjectBranchService({initialization,transitionRuntime,portService:new ProjectBranchPortService({store})});
  return initialization;
}

export function createPlatformOperationComposition({
  databaseStore: store, settings = () => ({}), projectService, sessionApplicationService, artifactService,
  collaborationCore, platformConfirmationService, sessionRuntimeReleaseService,
  listSessions, startProjectSession, launchAgentSession, getDefaultProviderId,
  emitEvent, projectDiscussionService, agentProviderRegistry, projectInitializationService
}) {
  const initialization = projectInitializationService ?? createProjectInitializationComposition({
    store, projectService, sessionApplicationService, projectDiscussionService, agentProviderRegistry, getDefaultProviderId
  });
  return new PlatformOperationService({
    store,
    projectService,
    sessionService: sessionApplicationService,
    artifactService,
    collaborationCore,
    confirmationService: platformConfirmationService,
    sessionRuntimeReleaseService,
    listSessions,
    initializeProject: (input, options) => initialization.create(input, options),
    verifyCreatedProject: result => initialization.verify(result),
    createSession: async ({
      agentId, providerId, taskId, title, prompt,
      sourceSessionId, idempotencyKey
    }) => {
      if (taskId) {
        const started = await startProjectSession({
          taskId,
          assigneeAgentId: agentId,

          providerId,
          title,
          idempotencyKey,
          sourceSessionId
        });
        return started.session;
      }
      const agent = await store.getAgent(agentId);
      if (!agent) {
        const error = new Error(`Agent not found: ${agentId}`);
        error.code = "AGENT_NOT_FOUND";
        throw error;
      }
      return launchAgentSession({ agent, providerId, title, prompt });
    },
    createTask: ({ taskInput, providerId, sourceSessionId, creationContextMessageId, idempotencyKey }) => createTaskAndSession({
      projectService,
      startProjectSession,
      taskInput,
      creationOrigin: {
        originType: "session",
        creatorSessionId: sourceSessionId,
        creationContextMessageId,
        operationId: idempotencyKey
      },
      sourceSessionId,
      settings,
      providerId: providerId ?? settings().newSessionDefaults?.taskCreation?.providerId ?? getDefaultProviderId(),
      idempotencyKey
    }),
    onEntityChanged: (type, payload) => emitEvent(type, payload)
  });
}
