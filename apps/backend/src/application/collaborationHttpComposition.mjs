import { handleCollaborationHttpRequest } from "../collaboration/collaborationHttpApi.mjs";
import { handleSessionContextReferenceHttpRequest } from "./sessionContextReferenceHttpApi.mjs";
import { handleScheduledSessionTaskHttpRequest } from "./scheduledSessionTaskHttpApi.mjs";

// Collaboration-facing HTTP wiring. Authorization remains in each handler;
// the host runs its global Store and development-preview guards first.
export function createCollaborationHttpRoutes({
  collaborationCore, sessionCollaborationV2Enabled, sessionCollaborationService,
  sessionChannelService, emitEvent, resolveSessionChannelRequest,
  notifyChannelRecipient, syncSessionChannelDeliveriesIntoAgentWorkQueue,
  sessionWorkspaceOperations, memoryOperationService, skillRegistryService, reportWorkerSessionAcceptanceForAgent,
  sessionContextReferenceService, scheduledSessionTaskService,
  scheduledSessionHttpActor, scheduledSessionHttpLogicalSessionId
}) {
  return function handleCollaborationRoutes({ request, response, url }) {
    if (handleCollaborationHttpRequest({
      request,
      response,
      url,
      core: collaborationCore,
      sessionCollaborationService: sessionCollaborationV2Enabled ? sessionCollaborationService : null,
      sessionChannelService,
      onChannelRequestStaged: async (channelRequest) => {
        emitEvent("SessionChannelAuthorizationRequested", {
          sessionId: channelRequest.requestingSessionId,
          channelRequest
        }, { sessionId: channelRequest.requestingSessionId });
      },
      onChannelRequestResolved: resolveSessionChannelRequest,
      onChannelMessageCreated: async (result) => {
        if (result.idempotentReplay) return;
        await notifyChannelRecipient(result.message.recipientSessionId);
        await syncSessionChannelDeliveriesIntoAgentWorkQueue();
      },
      onListWorkspaces: (agentId, metadata) => sessionWorkspaceOperations.listWorkspaces(metadata, agentId),
      onCreateWorktree: (agentId, input, metadata) => sessionWorkspaceOperations.createWorktree(metadata, agentId, input),
      onSwitchWorkspace: (agentId, input, metadata) => sessionWorkspaceOperations.switchWorkspace(metadata, agentId, input),
      onMemoryOperation: (agentId, tool, args, metadata) => memoryOperationService.execute({
        actorId: agentId,
        tool,
        arguments: args,
        metadata
      }),
      onSearchSkills: (agentId, intent, metadata) => skillRegistryService.searchForAgent(agentId, intent, metadata?.sessionId),
      onLoadSkill: (agentId, skillId, metadata) => skillRegistryService.loadForAgent(agentId, skillId, metadata?.sessionId),
      onReportWorkerSessionAcceptance: reportWorkerSessionAcceptanceForAgent
    })) {
      return true;
    }

    if (handleSessionContextReferenceHttpRequest({
      request,
      response,
      url,
      service: sessionContextReferenceService
    })) {
      return true;
    }

    if (handleScheduledSessionTaskHttpRequest({
      request,
      response,
      url,
      service: scheduledSessionTaskService,
      resolveActor: scheduledSessionHttpActor,
      resolveCurrentLogicalSessionId: scheduledSessionHttpLogicalSessionId,
      observePerformance: (measurement) => {
        console.info(`[scheduled-task-performance] ${JSON.stringify({ stage: "http", ...measurement })}`);
      }
    })) {
      return true;
    }
    return false;
  };
}
