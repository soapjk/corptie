import { interactionDynamicTools, callInteractionTool } from "./interactionDynamicTools.mjs";
import { executionChecklistDynamicTools, callExecutionChecklistTool } from "./executionChecklistDynamicTools.mjs";
import { verificationBudgetDynamicTools, callVerificationBudgetTool } from "./verificationBudgetDynamicTools.mjs";
import { sessionMailboxDynamicTools, callSessionMailboxTool } from "./sessionMailboxDynamicTools.mjs";
import { HostToolCatalog } from "./hostToolCatalog.mjs";
import { memoryDynamicTools, callMemoryDynamicTool } from "./memoryDynamicTools.mjs";
import { artifactDynamicTools, authorizeArtifactDynamicTool, callArtifactDynamicTool } from "./artifactDynamicTools.mjs";
import { workspaceDynamicTools } from "../runtime/workspaceDynamicTools.mjs";
import { createProjectCodeHostNamespace } from "../project-code/projectCodeDynamicTools.mjs";
import { collaborationDynamicTools, callCollaborationDynamicTool } from "../collaboration/collaborationDynamicTools.mjs";
import { authorizeCollaborationTool } from "../collaboration/collaborationToolAuthorization.mjs";
import { CollaborationHttpClient } from "../mcp/collaborationHttpClient.mjs";
import { skillDynamicTools, callSkillDynamicTool } from "./skillDynamicTools.mjs";
import { scheduledSessionTaskDynamicTools, callScheduledSessionTaskDynamicTool } from "./scheduledSessionTaskDynamicTools.mjs";
import { taskAcceptanceDynamicTools, callTaskAcceptanceDynamicTool } from "./taskAcceptanceDynamicTools.mjs";
import { platformDynamicTools, callPlatformDynamicTool } from "./platformDynamicTools.mjs";
import { projectChatDynamicTools, callProjectChatDynamicTool } from "./projectChatDynamicTools.mjs";
import { sceneDynamicTools, callSceneDynamicTool } from "../scenes/sceneDynamicTools.mjs";
import { contextReadDynamicTools, callContextReadDynamicTool } from "./contextReadDynamicTools.mjs";
import { integrationRegistryDynamicTools, callIntegrationRegistryDynamicTool } from "./integrationRegistryDynamicTools.mjs";

// The description returns only public field definitions, never stored responses.
const hasBoundSession = ({ metadata }) => Boolean(metadata?.sessionId);
const hasBoundWorkerSession = ({ metadata }) => Boolean(metadata?.sessionId && metadata.workerSessionId);

export function createHostToolCatalog({
  executionChecklistService, verificationBudgetService, memoryOperationService, artifactService, callWorkspaceDynamicTool,
  getProjectCodeApplicationService,
  sessionCollaborationV2Enabled, port, skillRegistryService,
  scheduledSessionTaskService, getBoundWorkerSessionForAgent,
  reportWorkerSessionAcceptanceForAgent, captureWorkerSessionIntegrationForAgent, sceneService,
  getToolMaterializationPort, getPlatformOperationService,
  getProjectChatOperationService, getSessionMailboxService, contextReadService, mcpRegistryService, onIntegrationChanged
}) {
  return new HostToolCatalog([
    { id: "interaction", tools: interactionDynamicTools, authorizeDiscover: hasBoundSession,
      authorize: hasBoundSession, execute: callInteractionTool },
    ...(verificationBudgetService ? [{ id: "verification", domainRevision: "3", tools: verificationBudgetDynamicTools,
      authorizeDiscover: hasBoundWorkerSession, authorize: hasBoundWorkerSession,
      execute: input => callVerificationBudgetTool(verificationBudgetService, input) }] : []),
    { id: "execution-checklist", domainRevision: "3", tools: executionChecklistDynamicTools,
      authorizeDiscover: hasBoundWorkerSession, authorize: hasBoundWorkerSession,
      execute: input => callExecutionChecklistTool(executionChecklistService, input) },
    { id: "mailbox", tools: sessionMailboxDynamicTools,
      authorize: ({ actorId, metadata }) => Boolean(actorId && metadata?.sessionId),
      execute: input => callSessionMailboxTool(getSessionMailboxService(), input) },
    {
      id: "integration-registry",
      tools: integrationRegistryDynamicTools,
      authorize: ({ actorId, metadata }) => Boolean(actorId && metadata?.sessionId),
      execute: (input) => callIntegrationRegistryDynamicTool({ mcpRegistryService,
        skillRegistryService, onChanged: onIntegrationChanged }, input)
    },
    {
      id: "memory",
      tools: memoryDynamicTools,
      execute: (input) => callMemoryDynamicTool(memoryOperationService, input)
    },
    {
      id: "artifacts",
      domainRevision: "3",
      tools: artifactDynamicTools,
      authorize: authorizeArtifactDynamicTool,
      execute: (input) => callArtifactDynamicTool(artifactService, input, {
        toolMaterializationPort: getToolMaterializationPort()
      })
    },
    {
      id: "workspace",
      tools: workspaceDynamicTools,
      execute: (input) => callWorkspaceDynamicTool(input)
    },
    createProjectCodeHostNamespace({
      getService: getProjectCodeApplicationService
    }),
    {
      id: "collaboration",
      domainRevision: "6",
      tools: sessionCollaborationV2Enabled
        ? collaborationDynamicTools
        : collaborationDynamicTools.filter((tool) => !tool.name.startsWith("corptie_sessions_")
          && !tool.name.startsWith("corptie_collaboration_worker_sessions_")
          && tool.name !== "corptie_collaboration_capabilities"),
      authorizeDiscover: authorizeCollaborationTool, authorize: authorizeCollaborationTool,
      execute: (input) => {
        const client = new CollaborationHttpClient({
          roleId: input.actorId,
          baseUrl: `http://127.0.0.1:${port}`,
          sessionScope: {
            sessionId: input.metadata?.sessionId,
            providerBindingId: input.metadata?.providerBindingId,
            projectId: input.metadata?.projectId,
            workerSessionId: input.metadata?.workerSessionId
          }
        });
        return callCollaborationDynamicTool(client, input.tool, input.arguments);
      }
    },
    {
      id: "skills",
      tools: skillDynamicTools,
      execute: (input) => callSkillDynamicTool(skillRegistryService, input)
    },
    {
      id: "scheduled-tasks",
      tools: scheduledSessionTaskDynamicTools,
      authorize: ({ metadata }) => Boolean(metadata?.logicalSessionId && metadata.providerBindingId),
      execute: (input) => callScheduledSessionTaskDynamicTool(scheduledSessionTaskService, input)
    },
    {
      id: "task-acceptance",
      domainRevision: "3",
      tools: taskAcceptanceDynamicTools,
      authorizeDiscover: hasBoundWorkerSession, authorize: hasBoundWorkerSession,
      execute: (input) => callTaskAcceptanceDynamicTool({
        getBoundWorkerSession: getBoundWorkerSessionForAgent,
        reportAcceptance: reportWorkerSessionAcceptanceForAgent,
        captureIntegration: captureWorkerSessionIntegrationForAgent
      }, input)
    },
    {
      id: "platform",
      domainRevision: "3",
      tools: platformDynamicTools,
      // Do not recommend administration as a fallback to ordinary Sessions.
      // Execution independently revalidates the same capability.
      authorizeDiscover: (input) => getPlatformOperationService()?.canAccess(input) === true,
      authorize: (input) => getPlatformOperationService()?.canAccess(input) === true,
      execute: (input) => callPlatformDynamicTool(getPlatformOperationService(), input)
    },
    {
      id: "project-chat",
      tools: projectChatDynamicTools,
      authorize: ({ metadata }) => Boolean(metadata?.sessionId),
      execute: (input) => callProjectChatDynamicTool(getProjectChatOperationService(), input)
    },
    {
      id: "context-read",
      tools: contextReadDynamicTools,
      authorize: ({ metadata }) => Boolean(metadata?.sessionId),
      execute: (input) => callContextReadDynamicTool(contextReadService, input)
    },
    {
      id: "scenes",
      domainId: "scenes",
      domainRevision: "1",
      tools: sceneDynamicTools,
      authorize: ({ metadata }) => Boolean(metadata?.sessionId),
      execute: (input) => callSceneDynamicTool(sceneService, input)
    }
  ]);
}
