import { createContextReadRecords } from "./business/contextRead.mjs";
import { createProviderWorkspaceBindingRecords } from "./business/providerWorkspaceBinding.mjs";
import { createArtifactRecords } from "./business/artifact.mjs";
import { createArtifactStorageLayoutRecords } from "./business/artifactStorageLayout.mjs";
import { createChildArtifactCleanupRecords } from "./business/childArtifactCleanup.mjs";
import { createChildArtifactSelectionRecords } from "./business/childArtifactSelection.mjs";
import { createChildManagementRouteRecords } from "./business/childManagementRoute.mjs";
import { createCoordinationDispatchResponseRecords } from "./business/coordinationDispatchResponse.mjs";
import { createCoordinationProgressRecords } from "./business/coordinationProgress.mjs";
import { createCoordinationSummaryRepairRecords } from "./business/coordinationSummaryRepair.mjs";
import { createExecutionChecklistRecords } from "./business/executionChecklist.mjs";
import { createManualChildStopRecords } from "./business/manualChildStop.mjs";
import { createMessageMentionContextRecords } from "./business/messageMentionContext.mjs";
import { createPlatformConfirmationRecords } from "./business/platformConfirmation.mjs";
import { createProviderEventProjectorRecords } from "./business/providerEventProjector.mjs";
import { createSessionAbilityPreferencesRecords } from "./business/sessionAbilityPreferences.mjs";
import { createSessionMailboxRecords } from "./business/sessionMailbox.mjs";
import { createSessionToolBindingProjectionRecords } from "./business/sessionToolBindingProjection.mjs";
import { createSkillMcpTurnContextRecords } from "./business/skillMcpTurnContext.mjs";
import { createTaskCollaborationEdgesRecords } from "./business/taskCollaborationEdges.mjs";
import { createTaskLifecycleDispatchBlockerRecords } from "./business/taskLifecycleDispatchBlocker.mjs";
import { createWorktreeExecutionBarrierRecords } from "./business/worktreeExecutionBarrier.mjs";
import { createCollaborationRoleRecords } from "./business/collaborationRole.mjs";
import { createCollaborationServiceRecords } from "./business/collaborationService.mjs";
import { createSessionChannelMailboxRecords } from "./business/sessionChannelMailbox.mjs";
import { createSessionChannelRecords } from "./business/sessionChannel.mjs";
import { createCoordinationDelegationRecords } from "./business/coordinationDelegation.mjs";
import { createCodeTaskObservabilityRecords } from "./business/codeTaskObservability.mjs";
import { createSceneApplicationRecords } from "./business/sceneApplication.mjs";

import { ExecutionChecklistRepository } from "./executionChecklistRepository.mjs";
import { createArtifactRetentionRecords } from "./artifactRetention.mjs";

export function createBusinessRecords(store) {
  return {
    artifactRetention: createArtifactRetentionRecords(store),
    contextRead: createContextReadRecords(store),
    providerWorkspaceBinding: createProviderWorkspaceBindingRecords(store),
    artifact: createArtifactRecords(store),
    artifactStorageLayout: createArtifactStorageLayoutRecords(store),
    childArtifactCleanup: createChildArtifactCleanupRecords(store),
    childArtifactSelection: createChildArtifactSelectionRecords(store),
    childManagementRoute: createChildManagementRouteRecords(store),
    coordinationDispatchResponse: createCoordinationDispatchResponseRecords(store),
    coordinationProgress: createCoordinationProgressRecords(store),
    coordinationSummaryRepair: createCoordinationSummaryRepairRecords(store),
    executionChecklistPlans: new ExecutionChecklistRepository(store),
    executionChecklist: createExecutionChecklistRecords(store),
    manualChildStop: createManualChildStopRecords(store),
    messageMentionContext: createMessageMentionContextRecords(store),
    platformConfirmation: createPlatformConfirmationRecords(store),
    providerEventProjector: createProviderEventProjectorRecords(store),
    sessionAbilityPreferences: createSessionAbilityPreferencesRecords(store),
    sessionMailbox: createSessionMailboxRecords(store),
    sessionToolBindingProjection: createSessionToolBindingProjectionRecords(store),
    skillMcpTurnContext: createSkillMcpTurnContextRecords(store),
    taskCollaborationEdges: createTaskCollaborationEdgesRecords(store),
    taskLifecycleDispatchBlocker: createTaskLifecycleDispatchBlockerRecords(store),
    worktreeExecutionBarrier: createWorktreeExecutionBarrierRecords(store),
    collaborationRole: createCollaborationRoleRecords(store),
    collaborationService: createCollaborationServiceRecords(store),
    sessionChannelMailbox: createSessionChannelMailboxRecords(store),
    sessionChannel: createSessionChannelRecords(store),
    coordinationDelegation: createCoordinationDelegationRecords(store),
    codeTaskObservability: createCodeTaskObservabilityRecords(store),
    sceneApplication: createSceneApplicationRecords(store)
  };
}
