import { workspaceHost } from "./runtime/system/host.mjs";
import { desktopRuntime } from "./runtime/system/desktop.mjs";
import { databaseActivity } from "./store/databaseWorkerActivity.mjs";
import { acceptsBudgetEvent, acceptsChecklistEvent, acceptsChildDeliveryEvent, acceptsCoordinationEvent } from "./domain/coordinationEventInterests.mjs";
import { isProviderToolItem, providerEnvelope } from "./application/providerEventEnvelope.mjs";
import { readCurrentDirectUserEvidence } from "./application/directUserMessageEvidence.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "./agent-provider/contracts.mjs";
import { AsyncCollaborationCore, AsyncSessionChannelService, AsyncSessionChannelMailboxService,
  AsyncSessionMailboxService, AsyncExecutionChecklistService } from "./application/asyncCoordinationServices.mjs";
import { CoordinationEffectDispatcher } from "./application/coordinationEffectDispatcher.mjs";
import { ChildArtifactReadPool } from "./store/childArtifactReadPool.mjs";
import { McpInteractionBroker } from "./application/mcpInteractionBroker.mjs";
import { computerUseBridgeFingerprint } from "./application/computerUseBridge.mjs";
import { builtinComputerUseConfig, computerUseEnginePreset, computerUseEngineFingerprint } from "./application/computerUseEngine.mjs";
import { isComputerUseMcpConfig, isComputerUseBridgeConfig, isBuiltinComputerUseConfig } from "./application/computerUseGatewayPolicy.mjs";
import { InitialMessageTitleService } from "./application/initialMessageTitleService.mjs";
import { logError } from "./utils/errorDiagnostics.mjs";
import { CodexAccountManager } from "./adapters/codexAccountManager.mjs";
import { ProviderRuntimeSettings } from "./application/providerRuntimeSettings.mjs";
import { createProviderCredentialAdapters, selectedCredentialEnvironment } from "./adapters/providerCredentialAdapters.mjs";
import { ProjectSessionAutomation } from "./application/projectSessionAutomation.mjs";
import { ExecutionChecklistContinuationService } from "./application/executionChecklistContinuationService.mjs";
import { CoordinationDecisionService } from "./application/coordinationDecisionService.mjs";
import { VerificationBudgetService } from "./application/verificationBudgetService.mjs";
import { recordManualChildStop } from "./application/manualChildStop.mjs";
import { createParentChildStop } from "./application/parentChildStop.mjs";
let verificationBudgetService = null;
import { TaskCoordinationService } from "./application/taskCoordinationService.mjs";
import { ShadowSessionService } from "./application/shadowSessionService.mjs";
import { ChildTaskReclamationService } from "./application/childTaskReclamationService.mjs";
import { CoordinationRequestService } from "./application/coordinationRequestService.mjs";
import { CoordinationTurnService } from "./application/coordinationTurnService.mjs";
import http from "node:http";
import { withdrawUnreceivedUserMessage } from "./application/userMessageWithdrawal.mjs";
import { deleteUnreceivedUserMessage } from "./application/userMessageDeletion.mjs";
import { routeBackendHttpRequest } from "./application/backendHttpRouter.mjs";
import { detailServiceFor } from "./application/detailDocumentService.mjs";
import { detailMigrationConfiguration } from "./application/detailMigrationConfiguration.mjs";
import { parseDetailWebCards } from "./application/detailWebPresentation.mjs";
import { createLocalDetailBusinessActionService } from "./application/detailBusinessActionComposition.mjs";
import { ClientSessionAPI } from "./application/clientSessionAPI.mjs";
import { createDetailBusinessReadPorts } from "./application/detailBusinessReadPorts.mjs";
import { createProductEventPublisher, isDispatchExecutionEvent } from "./application/productEventPublisher.mjs";
import { createStartupRecoveryOperations } from "./application/startupRecoveryOperations.mjs";
import {
  createAsyncSessionToolBindingProjection, desiredToolDomainIds
} from "./application/sessionToolBindingProjection.mjs";
import { createAsyncSessionToolContextResolver } from "./application/sessionToolScope.mjs";
import { createCodexNotificationReceiver } from "./adapters/codexNotificationReceiver.mjs";
import { createClaudeNotificationReceiver } from "./adapters/claudeNotificationReceiver.mjs";
import { createRuntimeAgentWorkQueue } from "./runtime/runtimeAgentWorkQueue.mjs";
import { createClaudeReplyProbe, createOpenClackyReplyProbe } from "./agent-provider/providers/providerReplyProbe.mjs";
import { readFile, rm, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { CodexEnvironmentRegistry } from "./runtime/codexEnvironmentRegistry.mjs";
import { createCodexEnvironmentRuntime } from "./agent-provider/bootstrap/codexEnvironmentRuntime.mjs";
import { createCodexEnvironmentSetup } from "./adapters/codexEnvironmentSetup.mjs";
import { FirstRunSetupService } from "./application/firstRunSetupService.mjs";
import { resolveExternalCommand, externalCommandCandidates } from "./utils/externalCommand.mjs";
import { createMockSessionFixtures } from "./application/mockSessionFixtures.mjs";
import { createBackendShutdown } from "./application/backendShutdown.mjs";
import { createWorkspaceTransitionContextReader } from "./application/workspaceTransitionContextReader.mjs";
import { basename, dirname, join, resolve } from "node:path";
import { pathExists, assertDirectory } from "./utils/localPathAccess.mjs";
import { sendJson, readJson } from "./application/backendHttpIO.mjs";
import { proxyEnvForProfile } from "./adapters/providerProxyEnv.mjs";
import { safeTurnFileChanges, turnDiffFor, writeTurnPatch, prepareExternalDiff, launchDiffTool } from "./application/turnDiffReview.mjs";
import { fileURLToPath } from "node:url";
import { createProviderModelCatalogLoaders } from "./adapters/providerModelCatalogLoaders.mjs";
import {
  codexAppServerSessionCapabilities, readCodexDefaultConfig,
  createCodexSessionConfiguration
} from "./adapters/codexSessionConfiguration.mjs";
import { createCodexConversationClear } from "./adapters/codexConversationClear.mjs";
import { createCodexSessionCommands } from "./adapters/codexSessionCommands.mjs";
import { createCodexTurnDispatcher } from "./adapters/codexTurnDispatcher.mjs";
import { createCodexSessionCreator } from "./adapters/codexSessionCreator.mjs";
import { parseChoiceStageWithConfiguredParser } from "./adapters/choiceParser.mjs";
import { createCodexChoiceProjection } from "./adapters/codexChoiceProjection.mjs";
import { resolveActiveSessionReference, resolveHistoricalSessionReference } from "./agent-provider/sessionBindingRepository.mjs";
import { createSessionApplicationComposition } from "./application/sessionApplicationComposition.mjs";
import { createSessionForkOperations } from "./application/sessionForkOperations.mjs";
import { createForkWorktree } from "./runtime/forkWorktree.mjs";
import { createSessionReadinessProjection } from "./application/sessionReadinessProjection.mjs";
import { createAutomaticSessionRecovery } from "./application/automaticSessionRecovery.mjs";
import { createPublishedSessionContexts } from "./application/publishedSessionContexts.mjs";
import { SessionBindingReadinessProbe } from "./application/sessionBindingReadinessProbe.mjs";
import { createSessionMessageOperation } from "./application/sessionMessageOperation.mjs";
import { SessionStateDiagnostics } from "./application/sessionStateDiagnostics.mjs";
import { RepositoryApplicationService } from "./application/repositoryApplicationService.mjs";
import { createWorktreeIntegrationServices } from "./application/worktreeIntegrationComposition.mjs";
import { MarkdownCommitPolicyService } from "./application/markdownCommitPolicyService.mjs";
import { BackgroundAgentService } from "./application/backgroundAgentService.mjs";
import { FoundationModelSettings } from "./application/foundationModelSettings.mjs";
import { taskCollaborationEdges } from "./application/taskCollaborationEdges.mjs";
import { TaskSummaryService } from "./application/taskSummaryService.mjs";
import { createSkillPackageDiscoveryAssistant } from "./application/skillPackageDiscoveryAssistant.mjs";
import { createHostToolCatalog } from "./application/hostToolCatalogComposition.mjs";
import { appliedToolMaterializationReceipt } from "./agent-provider/toolSchemaCapabilities.mjs";
import {
  ProviderSessionLifecycle,
  codexLifecycleAdapter
} from "./application/providerSessionLifecycle.mjs";
import { createPlatformOperationComposition, createProjectInitializationComposition } from "./application/platformOperationComposition.mjs";
import { createTaskWorktreeOperations } from "./application/taskWorktreeOperations.mjs";
import { createRepositoryWorktreeOperations } from "./application/repositoryWorktreeOperations.mjs";
import { createSessionCollaborationComposition } from "./application/sessionCollaborationComposition.mjs";
import { createManagedProviderSessionProjection } from "./application/managedProviderSessionProjection.mjs";
import { createRepositoryWorktreeStatusReader } from "./application/repositoryWorktreeStatusReader.mjs";
import { WorktreeAutoFollowService } from "./application/worktreeAutoFollowService.mjs";
import { ProjectChatContextService } from "./application/projectChatContextService.mjs";
import { ProjectDiscussionApplicationService } from "./application/projectDiscussionApplicationService.mjs";
import { createSessionErasureRecovery } from "./application/sessionErasureService.mjs";
import { ProjectChatOperationService } from "./application/projectChatDynamicTools.mjs";
import { createSessionWorkspaceComposition } from "./application/sessionWorkspaceComposition.mjs";
import { createWorkspaceSessionToolAuthority } from "./application/workspaceSessionToolAuthority.mjs";
import { createProviderTerminalLifecycle } from "./application/providerTerminalLifecycle.mjs";
import { createProviderWorkspaceSwitches } from "./application/providerWorkspaceSwitchOperation.mjs";
import { resolveWorkspaceTransitionRuntime } from "./application/workspaceTransitionRuntimeRouting.mjs";
import { archiveStoredSession } from "./application/sessionArchiveOperation.mjs";
import { handleSessionOrganizationHttpRequest } from "./application/sessionOrganizationHttpApi.mjs";
import { ProviderSettingsService } from "./application/providerSettingsService.mjs";
import { createCodexQuotaOverview } from "./adapters/codexQuotaOverview.mjs";
import { createAccountQuotaMonitor } from "./application/accountQuotaMonitor.mjs";
import { createSessionUsageReader } from "./application/sessionUsageReader.mjs";
import { createWorkerSessionExecutionComposition } from "./application/taskExecutionComposition.mjs";
import { WorkerSessionWorkspaceService } from "./application/taskWorkspaceService.mjs";
import { createProjectSessionStartupComposition } from "./application/projectSessionStartupComposition.mjs";
import { WorkspaceContinuationCoordinator } from "./application/workspaceContinuationCoordinator.mjs";
import { AsyncArtifactService } from "./application/asyncArtifactService.mjs";
import { ChatResourceService } from "./application/chatResourceService.mjs";
import { backfillHistoryOffMainThread, migrateStoreOffMainThread, repairCoordinationSummariesOffMainThread } from "./store/storeMigrationRunner.mjs";
import { createSessionTimelineReader } from "./application/sessionTimelineReader.mjs";
import { AsyncContextReadService } from "./application/asyncContextReadService.mjs";
import { createBenchmarkControlPlaneComposition } from "./application/benchmarkControlPlaneComposition.mjs";
import { handleBenchmarkHttpRequest } from "./benchmark/httpApi.mjs";
import { handleArtifactHttpRequest } from "./application/artifactHttpApi.mjs";
import { clientCapabilities } from "./application/clientCapabilities.mjs";
import { startClientDeviceGateway } from "./application/clientDeviceGatewayComposition.mjs";
import { createRuntimeFollowups, reconcileStartupQueue, runStartupMaintenanceSeries, scheduleBackendStartupMaintenance } from "./application/backendStartupMaintenance.mjs";
import { createSessionMessageReceiptReader } from "./application/sessionMessageReceiptReader.mjs";
import { createSessionInteractionCommands } from "./application/sessionInteractionCommands.mjs";
import { ToolHostService } from "./application/toolHostService.mjs";
import { SkillMcpGateway } from "./application/skillMcpGateway.mjs";
import { assignedCapabilitySummary } from "./application/skillMcpTurnContext.mjs";
import { McpRegistryService } from "./application/mcpRegistryService.mjs";
import { McpSessionAvailabilityService } from "./application/mcpSessionAvailabilityService.mjs";
import { AsyncSessionAbilityPreferences } from "./application/asyncSessionAbilityPreferences.mjs";
import { AsyncCorptieStore } from "./store/asyncCorptieStore.mjs";
import { handleMcpRegistryHttpRequest } from "./application/mcpRegistryHttpApi.mjs";
import { handleSessionToolHttpRequest } from "./application/sessionToolHttpApi.mjs";
import { requiredToolDomainsForSession as resolveSessionToolDomainRequirements } from "./application/sessionToolDomainRequirements.mjs";
import { ToolMaterializationPort } from "./application/toolMaterializationPort.mjs";
import {
  RegistryToolMaterializationPort,
  ToolHostMaterializationCoordinator
} from "./application/toolHostMaterializationCoordinator.mjs";
import { createClaudeProviderRuntime } from "./agent-provider/bootstrap/claudeProviderBootstrap.mjs";
import { createOpenClackyRuntimeManager } from "./agent-provider/bootstrap/openClackyRuntimeManagerComposition.mjs";
import { createOpenClackyProvider } from "./agent-provider/providers/openClackyProvider.mjs";
import { openClackyToolHostAttachment } from "./agent-provider/providers/openClackyToolHostAttachment.mjs";
import { OpenClackyWorkspaceTransitionPort } from "./agent-provider/adapters/openClackyWorkspaceTransitionPort.mjs";
import { ClaudeWorkspaceTransitionPort } from "./agent-provider/adapters/claudeWorkspaceTransitionPort.mjs";
import {
  claudeToolHostAttachment,
  codexToolHostAttachment
} from "./agent-provider/bootstrap/agentProviderBootstrap.mjs";
import { createProviderRuntimeRegistryComposition } from "./agent-provider/bootstrap/providerRuntimeRegistryComposition.mjs";
import { FeishuGatewayManager } from "./feishu/feishuGatewayManager.mjs";
import { handleFeishuHttpRequest } from "./feishu/feishuHttpApi.mjs";
import { createSessionChannelDeliveryOperation } from "./application/sessionChannelDeliveryOperation.mjs";
import { createCollaborationHttpRoutes } from "./application/collaborationHttpComposition.mjs";
import { ProjectApplicationService } from "./application/projectApplicationService.mjs";
import { createAndStartWorkerSession } from "./application/taskCreationApplicationService.mjs";
import { ChildDeliveryApprovalService } from "./application/childDeliveryApprovalService.mjs";
import { ChildTaskDeliveryService } from "./application/childTaskDeliveryService.mjs";
import { waitingForConflictRepair } from "./domain/childDeliveryJob.mjs";
let childTaskDeliveryService = null;
let taskCoordinationService = null;
import { SessionRuntimeReleaseService } from "./application/sessionRuntimeReleaseService.mjs";
import { createOpenAiEmbedder } from "./application/hubService.mjs";
import { AsyncHubService } from "./application/asyncHubService.mjs";
import { KnowledgeEffectDispatcher } from "./application/knowledgeEffectDispatcher.mjs";
import { AgentContextService } from "./application/agentContextService.mjs";
import { AsyncMemoryOperationService } from "./application/asyncMemoryOperationService.mjs";
import { AsyncMemoryRecallService } from "./application/asyncMemoryRecallService.mjs";
import { AsyncMemoryLifecycleService } from "./application/asyncMemoryLifecycleService.mjs";
import { SkillRegistryService } from "./application/skillRegistryService.mjs";
import { AsyncSceneApplicationService } from "./scenes/asyncSceneApplicationService.mjs";
import { handleSceneHttpRequest } from "./scenes/sceneHttpApi.mjs";
import { AsyncMemoryExtractor } from "./application/asyncMemoryExtractor.mjs";
import { AsyncMemoryExtractionScheduler } from "./application/asyncMemoryExtractionScheduler.mjs";
import { createMemoryModelClassifier, createLegacyMemoryClassifier } from "./application/memoryModelClassifier.mjs";
import { createMemoryTopicClassifier } from "./application/memoryTopicService.mjs";
import { AsyncMemoryTopicService } from "./application/asyncMemoryTopicService.mjs";
import { AssistantService, createAssistantIntentResolver } from "./application/assistantService.mjs";
import { createEntityHttpRoutes } from "./application/entityHttpComposition.mjs";
import { handleSshWorkspaceHttpRequest } from "./application/sshWorkspaceHttpApi.mjs";
import { SshConnectionService } from "./application/sshConnectionService.mjs";
import { SshWorkspaceProbeService } from "./application/sshWorkspaceProbeService.mjs";
import { SshWorkspaceTransport } from "./runtime/sshWorkspaceTransport.mjs";
import { AsyncSessionContextReferenceService } from "./application/asyncSessionContextReferenceService.mjs";
import { ScheduledSessionTaskService } from "./application/scheduledSessionTaskService.mjs";
import { createScheduledSessionRouteResolver } from "./application/scheduledSessionRoute.mjs";
import { handleDshHttpRequest } from "./dsh-adapter/dshHttpApi.mjs";
import { handlePlatformConfirmationHttpRequest } from "./application/platformConfirmationHttpApi.mjs";
import { handleSessionTurnHttpRequest } from "./application/sessionTurnHttpApi.mjs";
import { handleBackendRestartHttpRequest, handleBackendHealthHttpRequest } from "./application/backendLifecycleHttpApi.mjs";
import { rejectDevelopmentPreviewWrite, rejectUnavailableStoreRequest } from "./application/backendHttpGuards.mjs";
import {
  handleDshWebSocketUpgrade,
  broadcastDshMuxFrame,
  broadcastDshHostFrame,
} from "./dsh-adapter/dshWebSocket.mjs";
import { createDshLivePublisher } from "./dsh-adapter/dshLivePublisher.mjs";
import { rebaseCodexStoragePaths } from "./runtime/codexStorageRelocation.mjs";
import { migrateDataRoot } from "./runtime/dataRootLayout.mjs";
import { DataRootMigrationCoordinator } from "./runtime/dataRootMigrationCoordinator.mjs";
import { BackendRuntimeMaintenance } from "./application/backendRuntimeMaintenance.mjs";
import { BackendUpgradeService } from "./application/backendUpgradeService.mjs";
import { BackendDataRootOwnership } from "./runtime/backendDataRootOwnership.mjs";
import { AsyncProviderEventIngestionService } from "./application/asyncProviderEventIngestionService.mjs";
import { ConversationPersistence } from "./application/conversationPersistence.mjs";
import { isConversationEvent, readProviderIngressContext } from "./application/persistProviderFact.mjs";
import { ProviderTurnResponseWatchdog } from "./application/providerTurnResponseWatchdog.mjs";
import { createTurnExecutionProbe } from "./application/turnExecutionProbeComposition.mjs";
import { LegacySessionHistoryRepairService } from "./application/legacySessionHistoryRepairService.mjs";
import { compressSessionRecoveryHandoff } from "./application/sessionRecoveryHandoff.mjs";
import { createSessionRecoveryComposition } from "./agent-provider/bootstrap/sessionRecoveryComposition.mjs";
import { StoreDataLocation } from "./store/storeDataLocation.mjs";
import { StoreSettings } from "./store/storeSettings.mjs";
import { claudeExecutableCandidates, resolveClaudeCommand } from "./utils/bundledProviderCommands.mjs";
import { resolveCodexCommand, controlledCodexCommand, codexExecutableCandidates } from "./utils/codexCommand.mjs";
import { ProviderExecutableDiscovery } from "./application/providerExecutableDiscovery.mjs";
import { resolvePlatformAdminSession } from "./utils/platformAdminSession.mjs";
import { environmentForCommand } from "./utils/externalCommand.mjs";
import {
  sessionHasActiveRun,
  workspaceContinuationKeepsSessionActive
} from "./utils/sessionPresentation.mjs";
import { defaultWorkspacePath, sessionWorkspacePath } from "./utils/workspacePaths.mjs";
import { ensureCorptieCodexRuntime, resolveCorptieRuntimePaths } from "./runtime/corptieCodexRuntime.mjs";
import { createProviderStartupMaintenance } from "./agent-provider/bootstrap/providerStartupMaintenance.mjs";
import { ensureAgentWorkDir, recoverableAgentWorkDir } from "./runtime/agentWorkDir.mjs";
import { clearProjectAvatar as clearProjectAvatarFile } from "./runtime/agentAvatar.mjs";
import { ensureCorptieClaudeRuntime, resolveCorptieClaudeRuntimePaths } from "./runtime/corptieClaudeRuntime.mjs";
import { ensureCorptieOpenClackyRuntime, resolveCorptieOpenClackyRuntimePaths } from "./runtime/corptieOpenClackyRuntime.mjs";
import { OpenClackyServerRuntime, resolveOpenClackyCommand, resolveOpenClackyManagedPort } from "./runtime/openClackyServerRuntime.mjs";
import {
  codexPermissionsForSession,
  normalizeCodexApprovalPolicy,
  normalizeCodexSandbox
} from "./utils/codexPermissions.mjs";
import { creationSelection, normalizeNewSessionDefaults } from "./utils/newSessionDefaults.mjs";
import { configureBackendLogging, guardStandardStreams, recordFatalError } from "./utils/backendLogging.mjs";
import { createPersistentRuntimeLifecycle } from "./application/persistentRuntimeLifecycle.mjs";
import { createCollaborationProviderOptions } from "./adapters/collaborationProviderOptions.mjs";
import {
  logSessionMessageLatency
} from "./utils/sessionMessageLatency.mjs";
import { createGitWorkspaceSnapshot, inspectGitWorkspace } from "./utils/gitWorktreeInventory.mjs";
import { ForkingWorkspaceTransitionManager } from "./runtime/forkingWorkspaceTransitionManager.mjs";
import { GitWorkspaceManager } from "./runtime/gitWorkspaceManager.mjs";
import { GitHubPushManager } from "./runtime/gitHubPushManager.mjs";
import { GitCommitProtection } from "./runtime/gitCommitProtection.mjs";
import { assertManagedArtifactGitOperation } from "./runtime/artifactManagedGitGate.mjs";
import { cleanupArtifactCommitHook } from "./runtime/artifactCommitHook.mjs";
import { ProjectToolsetManager } from "./runtime/projectToolsetManager.mjs";
import { handleSessionGitHttpRequest } from "./application/sessionGitHttpApi.mjs";
import { handleSessionToolsetHttpRequest } from "./application/sessionToolsetHttpApi.mjs";
import { permittedGatewayWorkspaces } from "./application/windowsGatewayWorkspaces.mjs";
import { desktopWorkspaceRecovery } from "./application/desktopWorkspaceRecovery.mjs";
import { handleSessionWorkspaceHttpRequest } from "./application/sessionWorkspaceHttpApi.mjs";
import { createProjectCodeProductionComposition } from "./application/projectCodeProductionComposition.mjs";
import { initializeBackendStoreReadiness } from "./application/backendStoreReadiness.mjs";
import { activateStartupSessions } from "./application/startupSessionActivation.mjs";
import { createRepositoryWorktreeGitOperations } from "./application/repositoryWorktreeGitOperations.mjs";
import { createRepositoryGitEffectRecovery } from "./application/repositoryGitEffectRecovery.mjs";
import { createSessionGitHubPushOperations } from "./application/sessionGitHubPushOperations.mjs";
import { PROJECT_CODE_MODEL_RECOMMENDATION_ENABLED } from "./project-code/projectCodeDynamicTools.mjs";
import { assertWorkspaceRouteUsable } from "./runtime/workspaceRouteGuard.mjs";
import { WorkspaceRoutePreparationCache } from "./runtime/workspaceRoutePreparationCache.mjs";
import { createCommitMessageOperations } from "./application/commitMessageOperations.mjs";
import {
  resumeWorkAfterTransition,
  workspaceTransitionBlocksWork
} from "./runtime/workspaceTransitionBarrier.mjs";
import { ReplayEventLog } from "./utils/replayEventLog.mjs";
import { handleStateSyncHttpRequest } from "./application/stateSyncHttpApi.mjs";
import { handleSettingsReadHttpRequest, handleSettingsUpdateHttpRequest } from "./application/settingsHttpApi.mjs";
import { FoundationSettingsService, handleChoiceParserTestHttpRequest } from "./application/modelSettingsHttpApi.mjs";
import { BackendRuntimeActivity } from "./application/backendRuntimeActivity.mjs";
import { ObservationWorkerPort } from "./observability/observationWorkerPort.mjs";
import { handleCodeTaskObservabilityHttpRequest } from "./observability/codeTaskObservabilityHttpApi.mjs";
import {
  resolveStableSessionIdForProviderDetail
} from "./application/providerSessionIdentity.mjs";
import { RunIsolationAuthorityResolver, RunIsolationExecutionCoordinator } from "./runIsolation/index.mjs";
import { handleSessionTimelineHttpRequest } from "./application/sessionTimelineHttpApi.mjs";
import { handleSessionInteractionHttpRequest } from "./application/sessionInteractionHttpApi.mjs";
import { handleProviderModelsHttpRequest, handleProviderSetupHttpRequest } from "./application/providerSetupHttpApi.mjs";
import { handleRepositoryWorkspaceHttpRequest } from "./application/repositoryWorkspaceHttpApi.mjs";
import { handleSessionCollectionHttpRequest } from "./application/sessionCollectionHttpApi.mjs";
import { handleSessionMutationHttpRequest } from "./application/sessionMutationHttpApi.mjs";
import { deleteSessionWithOptionalMerge } from "./application/sessionDeletionOperation.mjs";
import { handleSessionRecoveryHttpRequest, handleSessionExecutionHttpRequest } from "./application/sessionExecutionHttpApi.mjs";
import { createControlPlaneProjection } from "./application/controlPlaneProjection.mjs";
import { createSessionTitleReservations } from "./application/sessionTitleReservations.mjs";
import { createWorkerSessionCommands } from "./application/sessionTaskCommands.mjs";
import { createTaskSessionProjection } from "./application/taskSessionProjection.mjs";
import { createProviderEventPublisher } from "./application/providerEventPublisher.mjs";
import { createTimelineChangeDispatcher } from "./application/timelineChangeDispatcher.mjs";
import { createScheduledSessionBoundary } from "./application/scheduledSessionBoundary.mjs";
import { createRepositoryActionHandlers } from "./application/repositoryActionHandlers.mjs";
import { historicalDetailProjection } from "./application/sessionWorkspacePresentation.mjs";
import { createProjectToolsetStatusReader } from "./application/projectToolsetStatusReader.mjs";
import { createProviderSessionRouteBootstrap } from "./application/providerSessionRouteBootstrap.mjs";
import { createSessionProviderAttachments } from "./application/sessionProviderAttachments.mjs";
import {
  prepareCodexProviderSessionInput as prepareCodexLaunchInput,
  prepareClaudeProviderSessionInput as prepareClaudeLaunchInput,
  startPreparedProjectSession as startPreparedProjectSessionWithAuthority
} from "./application/sessionLaunchPreparation.mjs";
import { seedDevelopmentFixtures } from "./application/developmentFixtureSeed.mjs";
import {
  createProjectToolsetAuthority, runtimeSourceIdentity
} from "./application/projectToolsetAuthority.mjs";
import { userMessageCommandSource } from "./domain/sessionMessageCommandSource.mjs";
import { createSessionWorkspaceInspection } from "./application/sessionWorkspaceInspection.mjs";
import { createSessionCreationOperation } from "./application/sessionCreationOperation.mjs";
import { createEntitySessionLaunchers } from "./application/entitySessionLaunchers.mjs";
import { createPostTurnWorkspaceOperations } from "./application/postTurnWorkspaceOperations.mjs";
import { createGatewayInventoryReader } from "./application/gatewayInventoryReader.mjs";
import { createCollaborationConfirmationCommands } from "./collaboration/collaborationConfirmationCommands.mjs";
import { createProviderResponseHandlers } from "./application/providerResponseHandlers.mjs";
import { createStateSyncPublisher, routeLiveProviderTerminal } from "./application/stateSyncPublisher.mjs";

// Best-effort background writes (product events, config previews, runtime-state
// snapshots, forecast state...) are intentionally fire-and-forget. Startup runs
// one-off SQLite migrations on the single writer; a queued write can wait past
// STORE_QUEUE_TIMEOUT's 10s deadline and reject with no awaiting caller. Node 24
// makes an unhandled rejection fatal, so that cosmetic failure used to take the
// whole local backend down (the settings page then showed a broken connection).
// Install the guard before any top-level await: log and keep serving instead.
guardStandardStreams();
process.on("uncaughtExceptionMonitor", recordFatalError);
process.on("unhandledRejection", reason => {
  logError("backend.unhandledRejection", reason);
});

let workspaceListener;
const environmentName = normalizeEnvironment(process.env.CORPTIE_ENV);
// A copied data root remains non-executable even if a later launch omits flags.
const developmentPreview = Boolean(process.env.CORPTIE_DATA_ROOT
  && pathExists(join(process.env.CORPTIE_DATA_ROOT, ".preview-only")));
if (developmentPreview && environmentName !== "development") {
  throw new Error("Preview snapshots may only be opened by Development.");
}
const port = Number(process.env.CORPTIE_BACKEND_PORT ?? (environmentName === "development" ? 47322 : 47321));
const runIsolationDataRoot = process.env.CORPTIE_RUN_ISOLATION_DATA_ROOT?.trim() || null;
const runIsolationCoordinator = runIsolationDataRoot && !developmentPreview
  ? new RunIsolationExecutionCoordinator({ dataRoot: runIsolationDataRoot, serviceOptions: {
      async canManageRun(source, run) {
        const [actor,target] = await Promise.all([domainStore.getWorkerSession(source.workerSessionId),
          domainStore.getWorkerSession(run.workerSessionId)]);
        return Boolean(actor?.project_id && actor.project_id === target?.project_id
          && !actor.archived && !actor.deletion_status && !target.deletion_status);
      }
    } })
  : null;
// Startup/Snapshot/Toolset production owners compose their authoritative ports
// here. Until that integration exists, executable Toolset actions fail closed.
let runIsolationAuthorityResolver = new RunIsolationAuthorityResolver();
// 会话快照只返回尾部窗口的完整消息，更早的历史通过补拉端点按需获取。
// 打开会话时前端只渲染尾部一屏，全量 text（千级消息约 1MB+）是切会话延迟的主因。
const sessions = new Map();
const { seedSessions, updateMockProgress } = createMockSessionFixtures({ sessions, now, emitEvent });
// The global product-event stream is only a wake-up/side-effect transport; the
// revisioned state stream and durable Session event log remain authoritative.
// Keep enough events for ordinary reconnects without retaining every event for
// the lifetime of the backend process.
const eventLog = new ReplayEventLog({
  capacity: Number(process.env.CORPTIE_GLOBAL_EVENT_REPLAY_CAPACITY ?? 4096)
});
const sseClients = new Set();
let productEventPublisher = null;
// Each state-stream client owns its own delivered revision. A shared cursor
// lets a newly connected client advance past a change before existing clients
// receive it, leaving their Session list stale until another mutation occurs.
const stateSyncPublisher = createStateSyncPublisher({
  readService: () => stateSyncService,
  readRevision: () => domainStore.readClientStateRevision(),
  recordSessionDiagnostic: (...args) => sessionStateDiagnostics.record(...args),
  invalidateDevices: () => {
    clientDeviceGateway?.inspectorEvents.invalidate();
    detailServiceFor(domainStore, detailMigration).invalidateStateChanges();
    clientDeviceGateway?.events.invalidate({ inventory: true, control: true });
    clientDeviceGateway?.events.publishState();
  }
});
const { stateSyncClients, writeStateSyncFrame, publishStateChangesIfNeeded, scheduleStateSyncPublish } = stateSyncPublisher;
let stateSyncService = null;
let publishedContexts;
let sessionBindingReadinessProbe = null;
let backendStoreReady = false;
let historyReadable = false;
let stateReadable = false;
// Progress of the (rare) on-startup schema upgrade. Exposed on /health so the
// App can show a real progress bar instead of a frozen-looking launch screen.
// Null when no migration is running (the steady-state case).
let schemaMigrationStatus = null;
let databaseSchemaVersion = null;
let schemaUpgradeId = null;
const startupBegin = performance.now();
// The stage line alone cannot distinguish "slow" from "never returned": when an
// await stalls the log simply stops. Remembering the open stage lets the
// watchdog below name the await that is actually holding the launch.
let openStartupStage = null;
let openStartupStageAt = Date.now();
let stallReportedAt = 0;
function startupStage(stage) {
  console.info("[backend-startup]", JSON.stringify({ stage, elapsedMs: Math.round(performance.now() - startupBegin) }));
  openStartupStage = stage === "storeReady" ? null : stage;
  openStartupStageAt = Date.now();
  stallReportedAt = openStartupStageAt;
}
const startupStallWatchdog = setInterval(() => {
  if (!openStartupStage) return;
  const now = Date.now();
  const stalledMs = now - openStartupStageAt;
  if (stalledMs < 5_000 || now - stallReportedAt < 30_000) return;
  stallReportedAt = now;
  console.warn("[backend-startup]", JSON.stringify({ stage: `${openStartupStage}.stalled`, stalledMs }));
}, 5_000);
startupStallWatchdog.unref();
const runtimeFollowups = createRuntimeFollowups();
const historyFollowups = createRuntimeFollowups();
let clientDeviceGateway = null;
const maintenance = new BackendRuntimeMaintenance();
let detailActionService = null;
const sessionStateDiagnostics = new SessionStateDiagnostics();
let taskExecutionOrchestrator = null;
let sessionWorkspaceOperations = null;
let projectCodeApplicationService = null;
let projectCodeStartupReceipts = null;
let projectSessionStartupCoordinator = null;
let projectSessionStartApplicationService = null;
let sessionRecoveryCoordinator = null;
let projectToolsetProduction = null;
let projectToolsetInitializer = null;
const dshLivePublisher = createDshLivePublisher({
  lastSessionEventSequence: (sessionId) => domainStore.lastSessionEventSequence(sessionId),
  broadcastDshMuxFrame, broadcastDshHostFrame
});
const { publishDshPromptStart, publishDshPromptFailure } = dshLivePublisher;
const runtimeActivity = new BackendRuntimeActivity({
  workerActivity: () => databaseActivity(dataLocation.dbPath),
  emitEvent,
  tickAgentWorkQueue: (...args) => tickAgentWorkQueue(...args),
  updateMockProgress
});
const reportedUnclassifiedProviderSessionIds = new Set();
const sessionCollaborationV2Enabled = process.env.CORPTIE_SESSION_COLLABORATION_V2 !== "0";
const dataLocation = new StoreDataLocation();
startupStage("resolveDataPath");
await dataLocation.resolveDataPath();
activateStoredBackendLogging();
if (!dataLocation.explicitPaths) {
  for (const key of ["TMPDIR", "TMP", "TEMP", "SQLITE_TMPDIR"]) {
    process.env[key] = dataLocation.layout.temporaryDirectory;
  }
}
startupStage("dataPathReady");
const storeSettings = new StoreSettings({
  getConfiguration: () => dataLocation.config,
  getDataRoot: () => dataLocation.dataRoot,
  writeConfig: config => dataLocation.writeConfig(config),
  environmentName
});
const domainStore = new AsyncCorptieStore({ maintainQuickMessageIndex: true,
  onOrdinaryScopeChanged: () => {
    publishedContexts?.changed();
    sessionBindingReadinessProbe?.scheduleOpenScopeRefresh();
  },
  onQueueProductEvents: ids => {
    // Events emitted by recovery are already durable. The startup replay
    // below picks them up once all of their consumers can run.
    if (developmentPreview || !backendStoreReady) return;
    if (ids) return getProductEventPublisher().publishPendingIds(ids);
    return replayPendingProductEvents();
  }
});
const detailMigration = { databaseStore:domainStore, ...detailMigrationConfiguration({ developmentPreview,
  webCardIDs: parseDetailWebCards(process.env.CORPTIE_DETAIL_WEB_CARDS) }) };
if (workspaceHost) domainStore.hostDirectories = workspaceHost.directories;
const {
  sessionToolMetadata, resolveToolHostBinding,
  prospectiveToolHostBinding, prepareDesiredWorkspaceToolMaterialization
} = createAsyncSessionToolBindingProjection({
  store: domainStore,
  prepareDesiredReplacement: (input) => toolHostMaterializationCoordinator.prepareDesiredReplacement(input)
});
let sshWorkspaceServices;
function getSshWorkspaceServices() {
  if (sshWorkspaceServices?.dataRoot !== dataLocation.dataRoot) {
    const repository = {
      connection: (id, options) => domainStore.query("sshWorkspaceConnection", [id], options),
      listConnections: (...args) => domainStore.sshWorkspaceListConnections(...args),
      location: (...args) => domainStore.sshWorkspaceLocation(...args),
      observation: (...args) => domainStore.sshWorkspaceObservation(...args),
      removeConnection: (...args) => domainStore.sshWorkspaceRemoveConnection(...args),
      registerConnection: (...args) => domainStore.sshWorkspaceRegisterConnection(...args),
      registerWorkspace: (...args) => domainStore.sshWorkspaceRegisterWorkspace(...args),
      recordObservation: (...args) => domainStore.sshWorkspaceRecordObservation(...args),
      recordConnectionState: (...args) => domainStore.sshWorkspaceRecordConnectionState(...args)
    };
    const connections = new SshConnectionService({ repository, referenceDirectory: join(dataLocation.dataRoot, "ssh", "references") });
    const transport = new SshWorkspaceTransport({ resolveConnection: (id, options) => connections.resolve(id, options) });
    sshWorkspaceServices = { dataRoot: dataLocation.dataRoot, repository, connections, transport,
      upgrades: new BackendUpgradeService(transport, {
        directory: join(dataLocation.dataRoot, "ssh", "upgrades"),
        binding: connectionId => {
          const authority = clientDeviceGateway?.authority.state;
          return authority?.hostShares?.find(h => h.deviceId === authority.serverId && h.connectionId === connectionId);
        }
      }),
      probes: new SshWorkspaceProbeService({ repository, transport }) };
  }
  return sshWorkspaceServices;
}
const turnObservability = new ObservationWorkerPort(() => ({
  dbPath: dataLocation.dbPath, configPath: dataLocation.configPath, dataRoot: dataLocation.dataRoot,
  observationRoot: storeSettings.settings().dataRoot ?? null, environment: environmentName
}));
let providerTurnResponseWatchdog = null;
let turnExecutionProbe = null;
const { scheduleTimelineChangePublish } = createTimelineChangeDispatcher({
  readChangeScope: (id, includeRevision) => domainStore.readTimelineChangeScope(id, includeRevision),
  invalidateDevices: (change) => clientDeviceGateway?.events.invalidate(change),
  publishDeviceTimeline: (sessionId) => clientDeviceGateway?.events.publishTimeline(sessionId),
  publishQuickMessages: (change) => {
    clientDeviceGateway?.events.publishQuickMessages(change);
    emitEvent("SessionQuickMessagesChanged", change, { sessionId: change.sessionId, recordSessionEvent: false });
  },
  scheduleTimelineChange: (change) => runtimeActivity.scheduleTimelineChange(change)
});
const providerEventPublisher = createProviderEventPublisher({
  store: domainStore, eventLog, sseClients, now,
  scheduleTimelineChangePublish, scheduleStateSyncPublish, scheduleAgentWorkDrain,
  onCommittedMessageDelivery: async (envelope) => {
    await taskSummaryService.onCommittedMessageDelivery(envelope);
    initialMessageTitleService.onCommittedMessageDelivery(envelope);
    memoryExtractionScheduler.wakeForCommittedMessage();
  },
  publishDeviceTimeline: (sessionId) => clientDeviceGateway?.events.publishTimeline(sessionId)
});
const { publishProviderEventOutbox, notifySessionEventListeners } = providerEventPublisher;
providerEventPublisher.addSessionEventListener(event => {
  if (event.type === "assistant.message.completed" || (event.type === "turn.completed" && event.payload?.hasAgentMessage)) {
    memoryExtractionScheduler.wakeForCommittedMessage();
  }
});
let observeSessionContextEvent = () => {};
const providerEventIngestion = new AsyncProviderEventIngestionService({
  store: domainStore,
  liveAdmissionForEvent: event => liveAdmissionForEvent(event),
  activeReference: id => sessionBindingReadinessProbe?.activeReference(id),
  observeActivity: context => {
    providerTurnResponseWatchdog?.observe(context);
    turnExecutionProbe?.observe(context);
  },
  onCommitted: publishProviderEventOutbox,
  observe: async (context) => {
    await observeSessionContextEvent(context);
    // The committed event and its watchdogs do not depend on optional statistics.
    void turnObservability.ingestProviderEvent(context)
      .catch(error => logError("turn-observability.ingest", error));
    providerTurnResponseWatchdog?.observe(context);
    turnExecutionProbe?.observe(context);
    return null;
  }
});
const workspaceRoutePreparationCache = new WorkspaceRoutePreparationCache({ ttlMs: 15_000 });
let codexResetForecastMonitor = null;
const sessionWithLogicalWorkspace = (session, logical) => session && logical
  ? domainStore.readSessionWorkspacePresentation(session, logical) : session;
const parseChoices = (text, settings, session) => parseChoiceStageWithConfiguredParser(text, settings, session,
  input => agentProviderRegistry.invoke("codex-app-server", AGENT_PROVIDER_CAPABILITIES.BACKGROUND_PROMPT, input));
const codexChoiceProjection = createCodexChoiceProjection({
  parseChoices,
  store: domainStore, readSettings: () => storeSettings.settings(), developmentPreview, emitEvent, now
});
const { scheduleCodexChoiceParseForText, bumpChoiceGeneration } = codexChoiceProjection;
const sessionTitleReservations = createSessionTitleReservations({ store: domainStore });
const { reserveSessionTitle } = sessionTitleReservations;
const collaborationCore = new AsyncCollaborationCore({ store: domainStore });
const {
  workspaceInventory,
  callWorkspaceDynamicTool
} = createWorkspaceSessionToolAuthority({
  store: domainStore, collaborationCore,
  getSessionWorkspaceOperations: () => sessionWorkspaceOperations
});
const managedProviderSessionProjection = createManagedProviderSessionProjection({
  store: domainStore,
  workspaceRoutePreparationCache,
  reportedUnclassifiedProviderSessionIds, now, emitEvent
});
let wakeSessionErasures;
const projectService = new ProjectApplicationService({
  prepareParentForChild: input => gitWorkspaces.prepareParentForChild(input),
  store: domainStore,
  onEntityChanged: (type, payload) => {
    if (type === "ProjectChanged" && payload.action === "deleted") wakeSessionErasures?.();
    return emitEvent(type, payload);
  }
});
const projectDiscussionService = new ProjectDiscussionApplicationService({ projectService, launch: (input) => launchProjectChatSession(input) });
let sessionRuntimeReleaseService = null;
const {
  reportWorkerSessionAcceptanceForAgent, getBoundWorkerSessionForAgent,
  captureWorkerSessionIntegrationForAgent
} = createWorkerSessionCommands({store: domainStore, projectService});
const cleanupRepositoryArtifactCommitHook = path => cleanupArtifactCommitHook(path);
const artifactService = new AsyncArtifactService({ store: domainStore,
  contentRootResolver: () => dataLocation.layout.artifactsDirectory });
const assertRepositoryArtifactCommit = (path, args) => assertManagedArtifactGitOperation(path, args, {
  verifyPromotion: fixed => artifactService.verifyRepositoryPromotion(fixed)
});
const contextReadService = new AsyncContextReadService({ store: domainStore });
const chatResourceService = new ChatResourceService({ store: domainStore, artifacts: artifactService, environmentRootResolver: () => dataLocation.layout.environmentRoot });
const sceneService = new AsyncSceneApplicationService({ store: domainStore });
let benchmarkControlPlane = null;
const dataRootMigrationCoordinator = new DataRootMigrationCoordinator({
  store: dataLocation,
  requiresNativeSelection: process.platform === "win32" && Boolean(workspaceHost),
  environment: environmentName,
  inspectBlockers: inspectDataRootMigrationBlockers,
  quiesce: quiescePersistentRuntime,
  resume: resumePersistentRuntime,
  migrateRoot: options => migrateDataRoot({
    ...options,
    keyTables: ["projects", "logical_sessions", "sessions", "artifact_versions"],
    beforeCommit: ({ stagingLayout }) => rebaseCodexStoragePaths({ ...options, stagingLayout })
  })
});
const projectChatContextService = new ProjectChatContextService({ store: domainStore, artifactService });
let projectChatOperationService = null;
let sessionCollaborationService = null;
const sessionChannelService = new AsyncSessionChannelService({ store: domainStore, publishSessionItem });
const channelMailbox = new AsyncSessionChannelMailboxService({ store: domainStore });
const sessionMailbox = new AsyncSessionMailboxService({ store: domainStore });
let projectSessionAutomation, checklistContinuationService = null, coordinationDecisionService = null;
const executionChecklistService = new AsyncExecutionChecklistService({ store: domainStore });
verificationBudgetService = new VerificationBudgetService({ store: domainStore,
  readOnly: developmentPreview,
  workingDirectory: sessionId => projectWorkingDirectoryForSession(sessionId),
  interrupt: sessionId => interruptUnifiedSession(sessionId, { type: "verification_budget" }, { reason: "verification_budget_exhausted" })
});
const {
  dispatchSessionChannelDelivery, inspectCollaborationSession
} = createSessionChannelDeliveryOperation({
  store: domainStore, sessionChannelService, now, channelMailbox,
  readySession(route) {
    const reference = sessionBindingReadinessProbe?.activeReference(route.providerSessionId);
    if (!reference?.ordinaryDispatch || reference.ordinaryDispatch.epoch !== domainStore.ordinaryMessageEpoch(reference)
        || reference.bindingId !== route.bindingId ||
        reference.routingVersion !== route.routingVersion || reference.logicalSessionId !== route.sessionId ||
        reference.sessionId !== route.providerSessionId || reference.metadata.logicalRoute?.transitionState) return null;
    return { reference, assertBindingCurrent: sessionBindingReadinessProbe.dispatchGuard(reference),
      ordinaryDispatch: reference.ordinaryDispatch,
      delivery: {deliveryId: null, sessionId: reference.sessionId, bindingId: route.bindingId, routingVersion: route.routingVersion} };
  },
  resumeSession: (sessionId, context) => sessionApplicationService.resumeSession(sessionId, context),
  sendMessage: sendUnifiedSessionMessage
});

const hubService = new AsyncHubService({
  store: domainStore,
  embedder: createOpenAiEmbedder(storeSettings.choiceParserSettings())
});
const memoryRecallService = new AsyncMemoryRecallService({ store: domainStore, hubService });
const memoryTopicService = new AsyncMemoryTopicService({ store: domainStore });
const memoryLifecycleService = new AsyncMemoryLifecycleService({ store: domainStore });
const agentContextService = new AgentContextService({ store: domainStore, hubService, recallService: memoryRecallService });
const memoryOperationService = new AsyncMemoryOperationService({
  store: domainStore,
  hubService,
  recallService: memoryRecallService,
  resolveAgentForSession: (sessionId) => collaborationCore.getAgentForSession(sessionId),
  onDiagnostic: (diagnostic) => console.warn("[memory-operation]", JSON.stringify(diagnostic))
});
const collaborationRouter = { route: input => domainStore.rankCollaborationResources(input) };
const memoryExtractor = new AsyncMemoryExtractor({ store: domainStore });
const memoryExtractionScheduler = new AsyncMemoryExtractionScheduler({ store: domainStore, extractor: memoryExtractor });
function publishMemorySourceChanges(rows) {
  const grouped = new Map();
  for (const { sessionId, itemId } of rows) {
    if (!grouped.has(sessionId)) grouped.set(sessionId, new Set());
    grouped.get(sessionId).add(itemId);
  }
  for (const [sessionId, ids] of grouped) {
    emitEvent("MessageMemorySourcesChanged", { sessionId, itemIds: [...ids] }, { sessionId, recordSessionEvent: false });
  }
}
const taskSessionProjection = createTaskSessionProjection({
  store: domainStore, memoryScheduler: memoryExtractionScheduler,
  emitEvent, sessionWithLogicalWorkspace
});
const { settleEntityWorkerSessionFromSession, settleWorkerSessionForWorkspaceContinuation, reconcileEntityWorkerSessionsAtStartup } = taskSessionProjection;
let settleMcpTurn = () => {};
const handleCommittedProviderTerminalLifecycle = createProviderTerminalLifecycle({
  store: domainStore,
  continuePendingWorkspaceTransition: (...args) => continuePendingWorkspaceTransition(...args),
  continuePendingProviderSwitch: (...args) => continuePendingProviderSwitch(...args),
  resumeWorkAfterTransition, scheduleAgentWorkDrain,
  onTurnSettled: entry => settleMcpTurn(entry),
  settleNativeTurn: (id, turn) => coordinationRequestService.settleNativeTurn(id, turn),
  checklistSettled: entry => checklistContinuationService?.onTurnSettled(entry)
});
const assistantService = new AssistantService({
  store: domainStore,
  projectService,
  intentResolver: createAssistantIntentResolver(storeSettings.choiceParserSettings()),
  onEntityChanged: (type, payload) => emitEvent(type, payload)
});
const collaborationMcpServerPath = fileURLToPath(new URL("./mcp/collaborationMcpServer.mjs", import.meta.url));
const bundledAgentMemoryPath = fileURLToPath(new URL(
  environmentName === "development"
    ? "../resources/agent/global-instructions.development.md"
    : "../resources/agent/global-instructions.production.md",
  import.meta.url
));
const bundledCollaborationSkillPath = fileURLToPath(new URL("../resources/skills/corptie-collaboration/SKILL.md", import.meta.url));
const bundledGitCommitProtectionPath = fileURLToPath(new URL(
  "../resources/git-commit-protection.json",
  import.meta.url
));
let providerRuntimeSettings;
const corptieCodexRuntimePaths = resolveCorptieRuntimePaths({ environmentName });
const corptieClaudeRuntimePaths = resolveCorptieClaudeRuntimePaths({ environmentName });
const {
  requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
  sessionTransitionCheckpoint, storedTransitionTimelineItems
} = createWorkspaceTransitionContextReader({
  store: domainStore, bundledAgentMemoryPath, corptieCodexRuntimePaths,
  corptieClaudeRuntimePaths
});
const {
  collaborationThreadOptionsWithAgentContext, collaborationProviderRuntimeOptionsWithAgentContext,
  claudeCollaborationRuntimeOptionsWithAgentContext, collaborationAgentContextInstructions
} = createCollaborationProviderOptions({
  agentContextService, collaborationMcpServerPath, port, environmentName
});
const corptieOpenClackyRuntimePaths = resolveCorptieOpenClackyRuntimePaths({ environmentName });
const antigravityHome = join(dataLocation.layout.runtimeDirectory, "antigravity", "home");
const discoverAntigravity = () => resolveExternalCommand("agy", { environmentVariables: ["ANTIGRAVITY_COMMAND"] });
const antigravityCommand = () => firstRunSetup.command("antigravity", discoverAntigravity);
async function antigravityEnvironment() {
  await mkdir(antigravityHome, { recursive: true, mode: 0o700 });
  return { ...process.env, HOME: antigravityHome, XDG_CONFIG_HOME: join(antigravityHome, ".config"),
    XDG_DATA_HOME: join(antigravityHome, ".local", "share"), XDG_STATE_HOME: join(antigravityHome, ".local", "state"),
    XDG_CACHE_HOME: join(antigravityHome, ".cache") };
}
const configuredOpenClackyBaseURL = process.env.OPENCLACKY_BASE_URL?.trim() || null;
const managedOpenClackyRuntime = configuredOpenClackyBaseURL ? null : new OpenClackyServerRuntime({
  command: () => firstRunSetup.command("openclacky", () => resolveExternalCommand("openclacky", { environmentVariables: ["OPENCLACKY_COMMAND"], extraCandidates: [resolveOpenClackyCommand()] })),
  port: resolveOpenClackyManagedPort(environmentName),
  cwd: corptieOpenClackyRuntimePaths.runtimeRoot,
  // OpenClacky 1.x stores configuration and Session state below HOME. Give the
  // Corptie-managed daemon an isolated home while retaining the backend's macOS
  // privacy grant and other launch context.
  env: () => ({ ...process.env, HOME: corptieOpenClackyRuntimePaths.providerHome })
});
// Global installation storage; runtime instructions are exposed only by the Session gateway.
const skillRegistryService = new SkillRegistryService({
  store: domainStore,
  packageRoot: join(dataLocation.dataRoot, "skill-packages"),
  skillsDirs: {},
  // 协作协议只是数据，不是 Provider 能力：与用户安装的 Skill 共用同一套
  // corptie_skill_search / corptie_skill_load 入口，不再向 Provider 目录分发副本。
  builtinSkills: [{
    skillId: "builtin:corptie-collaboration",
    name: "corptie-collaboration",
    displayName: "Corptie Session Channels",
    description: "Communicate through durable bidirectional Channels between exact Corptie Sessions: open or reuse a Channel, send and reply to Channel messages, inspect history, or revoke a Channel.",
    skillPath: bundledCollaborationSkillPath
  }]
});
const mcpRegistryService = new McpRegistryService({ store: domainStore, dataLocation, ephemeral: developmentPreview });
async function mcpAssignmentRevisionForAgent(agentId) {
  const skill = await skillRegistryService.mcpAssignmentRevisionForAgent(agentId);
  const standalone = await mcpRegistryService.installationRevision();
  return skill === "none" && standalone === "none" ? "none" : `${skill}:${standalone}`;
}
const sessionAbilityPreferences = new AsyncSessionAbilityPreferences({ store: domainStore });
skillRegistryService.sessionAbilityPreferences = sessionAbilityPreferences;
const mcpInteractions = new McpInteractionBroker({ store: domainStore, emitEvent, publishSessionItem });
const computerUsePreset = async () => {
  const selected = await computerUseEnginePreset({ dataDir: dataLocation.dataDir });
  return { ...selected, config: selected.config ? builtinComputerUseConfig(dataLocation.dataDir) : null };
};

const skillMcpGateway = new SkillMcpGateway({
  onElicitation: (input) => mcpInteractions.request(input),
  computerUseSupport: (input) => agentProviderRegistry.get(input.providerId ?? input.metadata?.providerId)
    .descriptor.metadata.computerUse?.supported === true,
  executionContext: async (input) => {
    const metadata = (await input.context.revalidate()).metadata;
    const { turnId, providerSessionId } = metadata;
    const native = input.providerRequestMeta?.["x-codex-turn-metadata"];
    if (native && (native.thread_id !== providerSessionId || native.turn_id !== turnId)) {
      throw Object.assign(new Error("MCP native call correlation is stale."), { code: "MCP_INTERACTION_STALE" });
    }
    return { ...metadata, turnId, providerSessionId,
      ...(native ? { requestMetadata: { "x-codex-turn-metadata": {
        thread_id: native.thread_id, turn_id: native.turn_id, call_id: native.call_id
      } } } : {}) };
  },
  onRuntimeEvent: (event) => mcpRegistryService.recordRuntimeEvent(event),
  resolveServers: async ({ actorId, providerId, context }) => {
    const reference = context.logicalSessionId ?? context.sessionId;
    const sessionPreferences = await sessionAbilityPreferences.preferences(reference);
    const servers = {
      ...await skillRegistryService.mcpServersForAgent(actorId, providerId, { isolateFailures: true, sessionReference: reference, sessionPreferences }),
      ...await mcpRegistryService.serversForSession(reference, sessionAbilityPreferences, sessionPreferences)
    };
    // Official JS hosts retain state: isolate their home by the actual Session binding.
    for (const config of Object.values(servers)) {
      if (!isComputerUseMcpConfig(config)) continue;
      if (isComputerUseBridgeConfig(config)) config.observationRevision = await computerUseBridgeFingerprint(config);
      if (isBuiltinComputerUseConfig(config)) config.observationRevision = await computerUseEngineFingerprint(config);
      const identity = createHash("sha256").update(`${reference}:${context.providerBindingId ?? context.bindingId}`).digest("hex");
      const home = join(dataLocation.dataDir, "computer-use", "sessions", identity);
      await mkdir(home, { recursive: true });
      config.cwd = home;
      config.isolatedEnv = true;
    }
    const enabled = new Set(sessionPreferences.enabledMcpServerIds);
    return Object.fromEntries(Object.entries(servers).filter(([, config]) => !config.serverId || enabled.has(config.serverId)));
  },
  assertSessionEnabled: (input, target) => sessionAbilityPreferences.assertTargetEnabled(
    input.metadata?.logicalSessionId ?? input.metadata?.sessionId, target),
  assertSessionRequest: input => sessionAbilityPreferences.assertRequestEnabled(
    input.metadata?.logicalSessionId ?? input.metadata?.sessionId, input.tool),
  resolveRevision: mcpAssignmentRevisionForAgent
});
settleMcpTurn = async ({ event, logicalRoute, session }) => {
  const logicalId = logicalRoute?.logicalSessionId ?? (await domainStore.getLogicalSessionByLegacySessionId(session.id))?.logicalSessionId;
  if (!logicalId) return;
  mcpInteractions.cancelSession(logicalId, event.turnId);
  void skillMcpGateway.endTurn(logicalId, event.turnId)
    .catch(error => logError("mcp.turn-ended", error));
};
const mcpSessionAvailabilityService = new McpSessionAvailabilityService({
  store: domainStore, gateway: skillMcpGateway, registry: mcpRegistryService, preferences: sessionAbilityPreferences,
  supportsToolRefresh: id => agentProviderRegistry.supports(id, AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME)
    && agentProviderRegistry.supports(id, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH)
});
// 把「Agent 启用的 Skill 解析」注入 AgentContextService，使 Agent 初始化上下文包含 Skill 信息。
agentContextService.resolveAgentSkills = (agentId, scope) => {
  return skillRegistryService.skillsForAgent(agentId, scope?.logicalSessionId ?? scope?.sessionId);
};
const resolveScheduledSessionRoute = createScheduledSessionRouteResolver({ store: domainStore, collaborationCore });
const {
  authorizeScheduledSessionTask, enqueueScheduledSessionWork,
  scheduledSessionHttpActor, scheduledSessionHttpLogicalSessionId
} = createScheduledSessionBoundary({
  store: domainStore, environmentName, collaborationCore, emitEvent, scheduleAgentWorkDrain, sessionMailbox,
  canDeliverScheduledMessage: (deviceId) => clientDeviceGateway?.authority.canDeliverScheduledMessage(deviceId),
  registerRuntimeQueuedWork: (...args) => registerRuntimeQueuedWork(...args),
  runtimeQueuePosition: (...args) => runtimeQueuePosition(...args)
});
const scheduledSessionTaskService = new ScheduledSessionTaskService({
  maintenance,
  store: domainStore,
  environment: environmentName,
  observeListPerformance: (measurement) => {
    console.info(`[scheduled-task-performance] ${JSON.stringify({ stage: "service", ...measurement })}`);
  },
  authorize: authorizeScheduledSessionTask,
  resolveRoute: resolveScheduledSessionRoute,
  resolveActorLogicalSessionId: async (actor) => actor?.type === "session"
    ? actor.id
    : null,
  enqueue: enqueueScheduledSessionWork,
  activate: async (payload) => {
    emitEvent("AutomationSessionActivationRequested", payload, { sessionId: payload.sessionId });
    const owner = await sessionMailbox.logical(payload.sessionId);
    await sessionMailbox.receiveEvent({ recipientSessionId: owner.logicalSessionId, sourceType: "system",
      sourceId: payload.automationId ?? payload.runId, body: "自动化请求激活此会话。", intent: "notification",
      idempotencyKey: `${payload.runId}:activation`,
      authorization: { ownerLogicalSessionId: owner.logicalSessionId, sourceId: payload.automationId ?? payload.runId } });
    return { delivered: true };
  },
  notify: async (payload) => {
    emitEvent("AutomationLocalNotificationRequested", payload, { sessionId: payload.sessionId });
    const owner = await sessionMailbox.logical(payload.sessionId);
    await sessionMailbox.receiveEvent({ recipientSessionId: owner.logicalSessionId, sourceType: "system",
      sourceId: payload.automationId ?? payload.runId, body: payload.body ?? payload.message ?? payload.title ?? "自动化通知。", intent: "notification",
      idempotencyKey: `${payload.runId}:notification`,
      authorization: { ownerLogicalSessionId: owner.logicalSessionId, sourceId: payload.automationId ?? payload.runId } });
    return { delivered: true };
  },
  onEvent: async (type, payload) => emitEvent(type, payload, {
    sessionId: payload.task?.logicalSessionId
      ? (await domainStore.getLogicalSession(payload.task.logicalSessionId))?.legacySessionId ?? null
      : null,
    source: { type: "scheduled_session_task", automationId: payload.task?.automationId ?? null }
  })
});
let platformOperationService = null;
let toolMaterializationPort = null;
const platformConfirmationService = {
  issue: input => domainStore.issuePlatformConfirmation(input),
  resolve: (id, approved) => domainStore.resolvePlatformConfirmation(id, approved),
  consume: input => domainStore.consumePlatformConfirmation(input)
};
const hostToolCatalog = createHostToolCatalog({
  executionChecklistService, verificationBudgetService,
  mcpRegistryService, onIntegrationChanged: (type, payload) => emitEvent(type, payload),
  memoryOperationService, artifactService, callWorkspaceDynamicTool,
  getProjectCodeApplicationService: () => projectCodeApplicationService,
  sessionCollaborationV2Enabled, port, skillRegistryService,
  scheduledSessionTaskService, getBoundWorkerSessionForAgent,
  reportWorkerSessionAcceptanceForAgent, captureWorkerSessionIntegrationForAgent, sceneService,
  getToolMaterializationPort: () => toolMaterializationPort,
  getPlatformOperationService: () => platformOperationService,
  getSessionMailboxService: () => sessionMailbox,
  getProjectChatOperationService: () => projectChatOperationService,
  contextReadService
});
let toolHostService = null;
const studioSource = environmentName === "development" && !developmentPreview
  ? process.env.CORPTIE_STUDIO_CODEX_SOURCE : undefined;
delete process.env.CORPTIE_STUDIO_CODEX_SOURCE;
const studioCommand = studioSource && controlledCodexCommand();
const codexAppServerCommand = () => studioCommand || firstRunSetup.command("codex-app-server", resolveCodexCommand);
const codexEnvironmentRegistry = new CodexEnvironmentRegistry({
  path: () => join(dataLocation.dataRoot, "codex-environments.json"),
  isolatedHome: corptieCodexRuntimePaths.codexHome
});
const codexRuntimeOptions = { environmentName, corptieHome: dataLocation.dataRoot, bundledMemoryPath: bundledAgentMemoryPath,
  collaborationMcpServerPath };
let managedCodexResources;
async function prepareCodexEnvironment(profile) {
  // Managed resources stay in Corptie even when execution uses a native Home.
  managedCodexResources ??= ensureCorptieCodexRuntime(codexRuntimeOptions).catch((error) => {
    managedCodexResources = null; throw error;
  });
  const resources = await managedCodexResources;
  await codexEnvironmentRegistry.validate(profile);
  if (profile.mode === "isolated" && profile.home !== corptieCodexRuntimePaths.codexHome) {
    return ensureCorptieCodexRuntime({ ...codexRuntimeOptions, codexHome: profile.home });
  }
  return resources;
}
const codexEnvironment = (profile, command = codexAppServerCommand()) => selectedCredentialEnvironment({
  ...environmentForCommand(command),
  ...proxyEnvForProfile(storeSettings.settings().agentProxy?.codex), CODEX_HOME: profile.home
}, "codex-app-server", profile.mode === "isolated" ? {} : null);
let nativeCodexInstructions;
async function codexEnvironmentInstructions() {
  nativeCodexInstructions ??= Promise.all([
    readFile(corptieCodexRuntimePaths.sharedMemoryPath, "utf8"),
    readFile(bundledCollaborationSkillPath, "utf8")
  ]).then(([memory, skill]) => [memory.replace(
    "Corptie supplies an isolated Provider configuration and state directory.",
    "The user explicitly selected their existing Codex Home for this Session; do not modify its configuration, instructions, or Skills."
  ), "# Corptie collaboration instructions", skill].join("\n\n"));
  return nativeCodexInstructions;
}
async function codexEnvironmentHasActiveSession(profile) {
  const threads = await domainStore.listProviderActiveThreads("codex-app-server");
  return threads.some(id => codexEnvironmentRegistry.forThread(id).profileId === profile.profileId);
}
const claudeEnvironment = () => {
  const env = selectedCredentialEnvironment({ ...process.env, CLAUDE_CONFIG_DIR: corptieClaudeRuntimePaths.configDir },
    "claude-sdk", providerRuntimeSettings?.sources["claude-sdk"]);
  return providerRuntimeSettings?.executionEnvironment("claude-sdk", env) ?? env;
};
const { loadCodexModels, loadClaudeModels, loadAntigravityModels, invalidateProviderModels, modelCatalogScope } = createProviderModelCatalogLoaders({
  defaultWorkspacePath, antigravityCommand, antigravityEnvironment, codexCommand: codexAppServerCommand,
  codexEnvironment: () => codexEnvironment(codexEnvironmentRegistry.current),
  codexAuthentication: studioSource ? () => {
    const profile = codexEnvironmentRegistry.current;
    return refresh => codexAccounts.executionAuthentication(profile, refresh);
  } : undefined,
  claudeCommand: () => firstRunSetup.command("claude-sdk", resolveClaudeCommand),
  claudeEnvironment
});
const { ensureCodexSessionPermissions, resolvedNewCodexRuntimeConfig } = createCodexSessionConfiguration({
  store:storeSettings, upsertManagedCodexSession,
  readDefaultConfig: () => readCodexDefaultConfig(codexEnvironmentRegistry.current.home)
});
const codexRuntime = createCodexEnvironmentRuntime({
  registry: codexEnvironmentRegistry, environment: codexEnvironment,
  externalAuthentication: Boolean(studioSource),
  assertProfileReady: (profile) => codexAccounts.assertProfileReady(profile),
  observeQuota: (profile, read) => codexAccounts.observeQuota(profile, read),
  executionAuthentication: (profile, refresh) => codexAccounts.executionAuthentication(profile, refresh),
  prepare: prepareCodexEnvironment, instructions: codexEnvironmentInstructions,
  canRelease: async profile => !await codexEnvironmentHasActiveSession(profile),
  resolveSourceThread: async (input) => {
    const logicalSessionId = input.dynamicToolMetadata?.logicalSessionId;
    const logical = logicalSessionId ? await domainStore.getLogicalSession(logicalSessionId) : null;
    return logical?.activeBinding?.providerId === "codex-app-server" ? logical.activeThreadId : null;
  },
  command: codexAppServerCommand,
  onNotification: (message, profile) => {
    if (message.method === "account/updated" && profile?.profileId === codexEnvironmentRegistry.current.profileId
      && codexRuntime.runningPrograms().some(program => program.profileId === profile.profileId && program.initialized)) {
      void firstRunSetup.invalidateConnectionTest("codex-app-server").catch(() => {});
    }
    handleCodexAppServerNotificationSafely(message);
  }
});
const codexEnvironmentSetup = createCodexEnvironmentSetup({
  registry: codexEnvironmentRegistry, environment: codexEnvironment,
  externalAuthentication: studioSource ? (profile, refresh) => codexAccounts.executionAuthentication(profile, refresh) : undefined,
  prepare: prepareCodexEnvironment, runtimeOptions: codexRuntimeOptions,
  prepareSelection: async (profile) => {
    codexRuntime.assertProfileCapacity(profile);
    await codexRuntime.refreshAuthentication(profile);
  },
  afterAuthentication: (profile) => codexRuntime.refreshAuthentication(profile),
  canImport: async profile => await codexRuntime.canRefreshAuthentication(profile)
    && !await codexEnvironmentHasActiveSession(profile)
});
const workspaceContinuationCoordinator = new WorkspaceContinuationCoordinator({
  store: domainStore,
  resolveAgent: async (sessionId) => await collaborationCore.getAgentForSession(sessionId)
    ?? await ensureCollaborationAgentForSession(await domainStore.getSession(sessionId)),
  registerQueuedWork: task => registerRuntimeQueuedWork(task.sessionId, task.operationId),
  scheduleDrain: (sessionId) => scheduleAgentWorkDrain(sessionId),
  onEvent: (type, payload) => {
    const sessionId = payload.logicalSession?.legacySessionId ?? payload.task?.sessionId ?? null;
    emitEvent(type, payload, {
      sessionId,
      source: { type: "workspace-continuation" }
    });
    const transitionId = payload.transitionId ?? payload.transition?.transitionId ?? null;
    if (transitionId) settleWorkerSessionForWorkspaceContinuation(transitionId);
  }
});
const compressWorkspaceHandoff = input => compressSessionRecoveryHandoff(
  request => backgroundAgentService.run(request), { ...input, timeoutMs: 10_000 }
);
async function workspaceHandoffModelWindow(providerId, model) {
  if (!agentProviderRegistry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.MODEL_LIST)) return null;
  try {
    const catalog = await agentProviderRegistry.invoke(providerId, AGENT_PROVIDER_CAPABILITIES.MODEL_LIST, {});
    return catalog?.models?.find(option => option.id === model)?.contextWindow ?? null;
  } catch {
    return null;
  }
}
const beginWorkspaceTransition = input => sessionBindingReadinessProbe.withRouteWrite(input.logicalSessionId,
  () => domainStore.beginWorkspaceTransition(input));
const workspaceTransitionManager = new ForkingWorkspaceTransitionManager({
  beginWorkspaceTransition,
  store: domainStore,
  providerPort: codexRuntime,
  prepareCandidateAttachment: (logical, providerBindingId) =>
    collaborationThreadOptionsForSession(logical.legacySessionId, {
      candidateBindingId: providerBindingId,
      sourceBindingId: logical.activeBinding.bindingId
    }),
  sourceTimelineItems: storedTransitionTimelineItems,
  compressHandoff: compressWorkspaceHandoff,
  resolveModelWindow: workspaceHandoffModelWindow,
  requiredInstructionSources: ({ cwd }) => requiredWorkspaceInstructionSources(cwd),
  globalInstructionSources: () => knownGlobalInstructionSources(),
  usesFixedGateway: id => toolHostService.usesFixedGateway(id),
  prepareToolMaterialization: async ({ logicalSessionId, sessionId, sourceBinding, binding }) => {
    const session = sessionId ? await domainStore.getSession(sessionId) : null;
    const source = sourceBinding?.bindingId
      ? await domainStore.getSessionToolCatalogMaterialization(logicalSessionId, sourceBinding.bindingId)
      : null;
    return toolHostMaterializationCoordinator.prepareDesiredReplacement({
      binding: await prospectiveToolHostBinding({ logicalSessionId, binding, session }),
      desiredDomains: desiredToolDomainIds(source)
    });
  },
  onRouteCommitted: async (event) => {
    await commitManagedCodexWorkspaceRoute(event);
    enqueueWorkspaceContinuationSafely(event.transitionId);
  }
});
// Execution preparation, recovery stabilization, restart and turn-change
// management are product orchestration, not Provider protocol. Each Provider
// supplies the few protocol-level calls through its adapter, so product code
// never branches on a Provider id for these operations.
const providerSessionLifecycle = new ProviderSessionLifecycle({
  store: domainStore,
  settings: () => storeSettings.settings(),
  adapters: {
    "codex-app-server": codexLifecycleAdapter({
      runtime: codexRuntime,
      ensureSessionPermissions: ensureCodexSessionPermissions,
      collaborationThreadOptionsForSession,
      ensureLogicalRouteForCodexSession
    })
  },
  collaborationThreadOptionsForSession,
  workspaceTransitionManager,
  workspaceRoutePreparationCache,
  assertWorkspaceRouteUsable,
  prepareExternalDiff,
  launchDiffTool,
  writeTurnPatch,
  safeTurnFileChanges,
  turnDiffFor,
  workspaceTransitionBlocksWork,
  sessionHasActiveRun,
  emitEvent
});
const claudeProviderRuntime = createClaudeProviderRuntime({
  store: domainStore,
  connectionOptions: () => providerRuntimeSettings.executionOptions("claude-sdk"),
  environment: claudeEnvironment,
  prepareSessionInput: prepareClaudeProviderSessionInput,
  onProviderEvent: handleClaudeProviderEventSafely,
  listModels: loadClaudeModels,
  onTurnSettled: handleClaudeTurnSettledSafely,
  prepareWorkspaceTransition: switchClaudeProviderWorkspace,
  bindWorkspace: (input) => domainStore.readProviderWorkspaceProof(input),
  inspectWorkspaceBinding: (input) => domainStore.readProviderWorkspaceProof(input),
  attachTools: async (attachment) => claudeToolHostAttachment(
    attachment,
    await withProjectChatClaudeContext(
      await claudeCollaborationRuntimeOptionsWithAgentContext(attachment.actorId, attachment.metadata),
      attachment.metadata
    )
  ),
  executable: () => firstRunSetup.command("claude-sdk", resolveClaudeCommand),
  resolveRuntimeOptions: (providerSessionId) => claudeRuntimeOptionsForSession(providerSessionId)
});
function publishSessionItem(sessionId, item) {
  clientDeviceGateway?.sessionSync.publishItem(sessionId, item);
  if (!developmentPreview) feishuGateway.forwardUpdate(sessionId, [item]);
}
function publishLiveProviderEvent(providerId, physicalId, mapEvent) {
  let pending, cached;
  // Reuse the envelope already mapped for live delivery. Capture the route
  // before a subsequent provider switch or a blocked ingress read.
  const envelopeFor = binding => {
    if (cached && cached.bindingId === binding.bindingId && cached.routingVersion === binding.routingVersion) return cached;
    const event = mapEvent(binding);
    if (event && !cached) {
      cached = event;
      if (isConversationEvent(event.type))
        pending = domainStore.conversationPersistence?.stageEvent(event, binding);
    }
    return event;
  };
  try {
    const reference = providerEventIngestion.tools?.reference(providerId, physicalId);
    const event = reference && envelopeFor(reference);
    if (event?.type?.startsWith("tool.") && isProviderToolItem(event.payload?.item)) {
      // Tools cannot settle a send or request a Feishu decision. In particular
      // do not read gateway assignments for every progress notification.
      if (!providerEventIngestion.tools?.alreadyFinished(event)) {
        clientDeviceGateway?.sessionSync.publishLive(providerId, physicalId, route =>
          route.bindingId === event.bindingId && route.routingVersion === event.routingVersion ? event : null,
          id => sessionBindingReadinessProbe.activeReference(id));
      }
      return;
    }
    routeLiveProviderTerminal(providerId, physicalId, envelopeFor, receiveLiveProviderEvent,
      sessionBindingReadinessProbe, stateSyncPublisher.publishLiveTerminal);
    const activeReference = sessionId => sessionBindingReadinessProbe?.activeReference(sessionId);
    clientDeviceGateway?.sessionSync.publishLive(providerId, physicalId, envelopeFor, activeReference);
    if (!developmentPreview) feishuGateway.forwardLive(providerId, physicalId, envelopeFor, activeReference);
  } catch (error) { logError("session-sync.live", error); }
  return pending;
}
const openClackyManager = createOpenClackyRuntimeManager({
  publishLiveProviderEvent, configuredOpenClackyBaseURL, managedOpenClackyRuntime,
  corptieOpenClackyRuntimePaths, store:storeSettings, eventStore: domainStore,
  executeToolCall: (input) => toolHostService.execute(input),
  collaborationAgentContextInstructions, sessionStateDiagnostics,
  providerEventIngestion, handleCommittedProviderTerminalLifecycle, now
});
const openClackyWorkspaceTransitionManager = new ForkingWorkspaceTransitionManager({
  beginWorkspaceTransition,
  store: domainStore,
  providerPort: new OpenClackyWorkspaceTransitionPort({
    store: domainStore,
    manager: openClackyManager,
    instructionSources: requiredWorkspaceInstructionSources,
    bootstrapSession: async (options = {}) => {
      const cwd = typeof options.cwd === "string" && options.cwd.trim()
        ? options.cwd.trim()
        : null;
      if (!cwd) throw new Error("OpenClacky workspace handoff requires a target cwd.");
      return openClackyManager.create({
        title: options.title ?? "OpenClacky Workspace",
        cwd,
        ...(options.dynamicToolAgentId ? { actorId: options.dynamicToolAgentId } : {})
      });
    }
  }),
  sourceTimelineItems: storedTransitionTimelineItems,
  compressHandoff: compressWorkspaceHandoff,
  resolveModelWindow: workspaceHandoffModelWindow,
  requiredInstructionSources: ({ cwd }) => requiredWorkspaceInstructionSources(cwd),
  globalInstructionSources: () => knownGlobalInstructionSources(),
  usesFixedGateway: id => toolHostService.usesFixedGateway(id),
  prepareToolMaterialization: prepareDesiredWorkspaceToolMaterialization,
  onRouteCommitted: async (event) => {
    const logical = await domainStore.getLogicalSession(event.logicalSessionId);
    const sessionId = logical?.legacySessionId;
    if (!sessionId) return;
    const previous = await domainStore.getSession(sessionId);
    if (previous) {
      emitEvent("SessionWorkspaceSwitched", {
        session: await sessionWithLogicalWorkspace(previous, logical),
        ...event
      }, { sessionId });
    }
    enqueueWorkspaceContinuationSafely(event.transitionId);
  }
});
const claudeWorkspaceTransitionManager = new ForkingWorkspaceTransitionManager({
  beginWorkspaceTransition,
  store: domainStore,
  providerPort: new ClaudeWorkspaceTransitionPort({
    store: domainStore,
    manager: claudeProviderRuntime.manager,
    instructionSources: requiredWorkspaceInstructionSources
  }),
  sourceTimelineItems: storedTransitionTimelineItems,
  compressHandoff: compressWorkspaceHandoff,
  resolveModelWindow: workspaceHandoffModelWindow,
  requiredInstructionSources: ({ cwd }) => requiredWorkspaceInstructionSources(cwd),
  globalInstructionSources: () => knownGlobalInstructionSources(),
  usesFixedGateway: id => toolHostService.usesFixedGateway(id),
  prepareToolMaterialization: prepareDesiredWorkspaceToolMaterialization,
  onRouteCommitted: async (event) => {
    await commitManagedClaudeWorkspaceRoute(event);
    enqueueWorkspaceContinuationSafely(event.transitionId);
  }
});
const providerWorkspaceSwitches = createProviderWorkspaceSwitches({
  store: domainStore, ensureLogicalRouteForCodexSession, sessionTransitionCheckpoint,
  workspaceTransitionManager, claudeWorkspaceTransitionManager,
  openClackyWorkspaceTransitionManager,
  collaborationThreadOptionsForSession, emitEvent
});
const {
  resumeCodexProviderSession, probeCodexProviderBinding, deleteCodexProviderSession,
  renameCodexProviderSession, readCodexProviderAccountUsage, readCodexProviderSessionUsage,
  interruptCodexProviderSession, updateCodexProviderConfiguration,
  updateCodexProviderPermissions, respondCodexProviderApproval, respondCodexProviderUserInput
} = createCodexSessionCommands({
  store: domainStore, codexRuntime, now, codexAppServerSessionCapabilities, upsertManagedCodexSession,
  collaborationThreadOptionsForSession,
  invalidateWorkspaceRoute: (logicalSessionId) => workspaceRoutePreparationCache.invalidate(logicalSessionId)
});
const { sendCodexProviderMessage } = createCodexTurnDispatcher({
  store: domainStore, codexRuntime, bumpChoiceGeneration,
  resolvePreparedWorkspaceRoute: (snapshot, threadId) => providerSessionLifecycle.resolvePreparedWorkspaceRoute(snapshot, threadId),
  ensureCodexSessionPermissions, sessionWithLogicalWorkspace, collaborationThreadOptionsForSession
});
const { clearCodexAppServerSession } = createCodexConversationClear({
  deleteSession: (id, context) => sessionApplicationService.deleteSession(id, context),
  codexRuntime, collaborationCore, ensureCodexSessionPermissions,
  reserveSessionTitle, collaborationThreadOptionsForSession, codexAppServerSessionCapabilities,
  ensureLogicalRouteForCodexSession, sessionWithLogicalWorkspace, upsertManagedCodexSession, emitEvent
});
const gitWorkspaces = new GitWorkspaceManager({
  store: domainStore,
  stopWorktreeOccupants: (path, assertScope, sessionIds) =>
    taskDeletionService.backgroundProject.stopOccupants(path, assertScope, sessionIds),
  onDirectCommitReleased: (repositoryId, reviewedWorktreeId) =>
    setImmediate(() => childTaskDeliveryService?.onRepositoryCommitReleased(repositoryId, reviewedWorktreeId)),
  transitions: workspaceTransitionManager,
  ensureCommitGate: assertRepositoryArtifactCommit,
  prepareCommitProtection: path => gitCommitProtection.resolve(path),
  taskWorktreesRoot: ({ repositoryId }) => resolve(
    dataLocation.layout.worktreesDirectory,
    repositoryId.split(":").at(-1)
  ),
  observePerformance: (measurement) => {
    console.info(`[worktree-performance] ${JSON.stringify(measurement)}`);
  }
});
const projectToolsets = new ProjectToolsetManager({
  runIsolationCoordinator,
  validationReceiptResolver: (receiptId) => projectToolsetProduction?.resolveToolsetReceipt(receiptId) ?? null
});
const gitCommitProtection = new GitCommitProtection({ configPath: bundledGitCommitProtectionPath });
const gitHubPushes = new GitHubPushManager({
  commitProtection: gitCommitProtection,
  ensureCommitGate: assertRepositoryArtifactCommit
});
const nativeProviderEvents = {
  publishNativeAcpEvent(reference, event) {
    return publishLiveProviderEvent(reference.providerId, reference.providerSessionId, binding =>
      (!reference.bindingId || reference.bindingId === binding.bindingId) && providerEnvelope(binding, event));
  },
  async ingestNativeAcpEvent(reference, event, pending) {
    const context = await readProviderIngressContext(domainStore, reference.providerId, reference.providerSessionId,
      isConversationEvent(event.type));
    const binding = context.binding;
    if (!binding || (reference.bindingId && binding.bindingId !== reference.bindingId)) {
      if (pending) await domainStore.conversationPersistence.forget(pending);
      throw new Error("ACP Session binding changed");
    }
    const result = await providerEventIngestion.ingest(pending?.args[0] ?? providerEnvelope(binding, event), pending);
    if (result.status === "applied") await handleCommittedProviderTerminalLifecycle(result);
  }
};
const agentProviderRegistry = createProviderRuntimeRegistryComposition({
  antigravityCommand, antigravityEnvironment, loadAntigravityModels, ...nativeProviderEvents,
  readProviderWorkspaceProof: input => domainStore.readProviderWorkspaceProof(input),
  store:domainStore, claudeProviderRuntime, codexRuntime, openClackyManager,
  openClackyToolHostAttachment, applyOpenClackyToolPlanAtTurnBoundary,
  switchOpenClackyProviderWorkspace, prepareCodexProviderSessionInput,
  createCodexProviderSession, resolvedNewCodexRuntimeConfig,
  forkCodexSession: (input, context) => codexSessionCreator.create(input, context.forkSource),
  resumeCodexProviderSession, probeCodexProviderBinding,
  prepareCodexProviderExecution, stabilizeCodexRecoverySession,
  deleteCodexProviderSession, restartCodexProviderSession,
  renameCodexProviderSession, loadCodexModels, sendCodexProviderMessage,
  clearCodexAppServerSession, interruptCodexProviderSession,
  respondCodexProviderApproval, respondCodexProviderUserInput,
  manageCodexTurnChanges, updateCodexProviderConfiguration,
  updateCodexProviderPermissions, readCodexProviderAccountUsage,
  readCodexQuotaOverview: input => codexOverview(input),
  readCodexProviderSessionUsage, switchCodexProviderWorkspace,
  codexToolHostAttachment, withProjectChatCodexContext,
  collaborationProviderRuntimeOptionsWithAgentContext
});
let showcase = null;
if (environmentName === "development" && !developmentPreview && process.env.CORPTIE_DATA_ROOT
    && dataLocation.dataRoot === process.env.CORPTIE_DATA_ROOT) {
  const { showcaseLanguage, createShowcaseProvider } = await import("./agent-provider/providers/developmentShowcaseProvider.mjs");
  const language = showcaseLanguage(environmentName, dataLocation.dataRoot);
  if (language) {
    const provider = createShowcaseProvider({ store: domainStore, language, ...nativeProviderEvents });
    showcase = agentProviderRegistry.register(provider);
  }
}
// Composition root: provider-specific executable ports are confined here.
const codexNotificationReceiver = createCodexNotificationReceiver({
  publishLiveProviderEvent, store: domainStore, codexRuntime, sessionStateDiagnostics, requireSessionReference: requireAsyncSessionReference,
  chatResourceService, agentProviderRegistry, providerEventIngestion, now,
  scheduleCodexChoiceParseForText, handleCommittedProviderTerminalLifecycle
});
const { handleCodexAppServerNotificationSafely } = codexNotificationReceiver;

const claudeNotificationReceiver = createClaudeNotificationReceiver({
  publishLiveProviderEvent, store: domainStore, emitEvent, sessionWithLogicalWorkspace, providerEventIngestion,
  sessionStateDiagnostics, now, handleCommittedProviderTerminalLifecycle
});

providerRuntimeSettings = new ProviderRuntimeSettings({
  path: () => join(dataLocation.layout.stateDirectory, "provider-credential-sources.json"),
  adapters: { ...createProviderCredentialAdapters({ antigravityHome, codexPaths: corptieCodexRuntimePaths,
    claudePaths: corptieClaudeRuntimePaths, openClackyPaths: corptieOpenClackyRuntimePaths,
    nativeCodexHome: codexEnvironmentRegistry.nativeHome }),
    ...(showcase && { [showcase.id]: { runtimeDirectory: dataLocation.dataRoot,
      unsupportedReason: showcase.displayName } }) },
  isBusy: async providerId => (agentProviderRegistry.activeExecutions.get(providerId) ?? 0) > 0
    || await domainStore.hasProviderActiveThread(providerId),
  onChanged: (providerId) => {
    invalidateProviderModels(providerId);
    // Notification must not wait for the setup queue held by session preparation.
    trackStartupMaintenance(firstRunSetup.invalidateConnectionTest(providerId).catch(error => {
      logError("provider-setup.invalidate", error, { providerId });
    }));
  }
});
const codexCredentialReader = providerRuntimeSettings.adapters["codex-app-server"];
if (studioSource && (!showcase || !studioCommand || basename(dirname(dataLocation.dataRoot)) !== "showcase-studio")) {
  throw new Error("Studio Codex requires its dedicated installation and fixed program.");
}
const AccountManager = studioSource ? (await import("./adapters/studioCodexAccounts.mjs")).StudioCodexAccounts : CodexAccountManager;
const codexAccounts = new AccountManager({
  sourceRoot: studioSource,
  path: () => join(dataLocation.layout.stateDirectory, "codex-accounts.json"),
  registry: codexEnvironmentRegistry,
  readSource: (source) => codexCredentialReader.read(source),
  sourceKinds: codexCredentialReader.sourceKinds,
  candidates: codexCredentialReader.candidates,
  prepare: prepareCodexEnvironment,
  environment: codexEnvironment,
  command: codexAppServerCommand,
  isBusy: async profile => !await codexRuntime.canUpdateExecutionAccount(profile) || await codexEnvironmentHasActiveSession(profile),
  bindingCount: async (profile) => {
    const threads = new Set([...Object.keys(codexEnvironmentRegistry.state.threads), ...codexEnvironmentRegistry.newThreadRoutes.keys()]);
    if (profile.profileId === codexEnvironmentRegistry.legacy.profileId) {
      for (const id of await domainStore.listProviderSessionBindings("codex-app-server")) threads.add(id);
    }
    return [...threads].filter(id => codexEnvironmentRegistry.forThread(id).profileId === profile.profileId).length;
  },
  recycle: (profile) => codexRuntime.recycleExecutionAccount(profile),
  onSelected: async () => {
    invalidateProviderModels("codex-app-server");
    await firstRunSetup.invalidateConnectionTest("codex-app-server");
    sessionBindingReadinessProbe.invalidateProvider("codex-app-server");
    await domainStore.invalidateProviderSessionProjections("codex-app-server");
  }
});
agentProviderRegistry.executionPolicy = {
  isEnabled: (providerId) => firstRunSetup.isEnabled(providerId),
  assertAllowed: (providerId) => {
    maintenance.assertCanExecute();
    return firstRunSetup.assertExecutionAllowed(providerId);
  },
  prepare: (providerId, _capability, args) => firstRunSetup.provider(providerId).accounts
    ? undefined : providerRuntimeSettings.prepareExecution(providerId, args)
};

const firstRunSetup = new FirstRunSetupService({
  runtimeSettings: providerRuntimeSettings,
  path: () => join(dataLocation.dataRoot, "first-run-setup.json"),
  hasProjects: () => domainStore.firstRunHasProjects(),
  hasProviderUsage: providerId => domainStore.firstRunHasProviderUsage(providerId),
  firstProjectSession: () => domainStore.firstRunProjectSession(),
  findAssistantSession: () => domainStore.firstRunAssistantSession(),
  createAssistantSession: providerId => launchFirstRunSession(providerId),
  ensureAssistantGreeting: (sessionId, language) => domainStore.ensureFirstRunAssistantGreeting(sessionId, language),
  onDefaultChanged: (providerId) => {
    if (!providerId) return;
    agentProviderRegistry.defaultProviderId = providerId;
    backgroundAgentService.defaultProviderId = providerId;
    trackStartupMaintenance(taskSummaryService.onProviderChanged());
    projectChatOperationService.defaultProviderId = providerId;
    sessionCollaborationService.defaultProviderId = providerId;
  },
  providers: [
    ...(showcase ? [{
      id: showcase.id, name: showcase.displayName, discover: () => process.execPath,
      configure: path => { if (path !== process.execPath) throw new Error("The local demo runs in-process."); },
      probe: async path => {
        if (path !== process.execPath) throw new Error("The local demo runs in-process.");
        const main = await requireAsyncSessionReference("session:showcase-favorites");
        const result = await agentProviderRegistry.invoke(showcase.id, AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE, main);
        return { ok: result.ready, effectiveModel: showcase.displayName };
      }
    }] : []),
    { id: "codex-app-server", name: "Codex", discover: resolveCodexCommand,
      programDiscovery: new ProviderExecutableDiscovery({ candidates: codexExecutableCandidates,
        controlledPath: controlledCodexCommand }),
      runningPrograms: () => codexRuntime.runningPrograms(),
      withProgramTransition: async (path, probe, operation) => {
        const saved = firstRunSetup.state.providers["codex-app-server"];
        if (codexAppServerCommand() === path && saved?.probe?.fingerprint === probe.fingerprint) return operation();
        codexAccounts.assertNoPendingLogin();
        return codexRuntime.withExecutableTransition(operation);
      },
      ...codexEnvironmentSetup,
      accounts: codexAccounts,
      authentication: undefined,
      resolveEnvironment: () => codexEnvironmentRegistry.current,
      configureEnvironment: () => {},
      probe: async (path, options) => {
        if (studioSource && path !== studioCommand) throw new Error("Studio 仅允许使用已配置的 Codex 程序。");
        await codexAccounts.assertProfileReady(options.environment);
        return codexEnvironmentSetup.probe(path, options);
      },
      prepare: async () => {
        await prepareCodexEnvironment(codexEnvironmentRegistry.current);
        await codexRuntime.initialize();
        setProviderRuntimeReadiness("codex-app-server", { state: "ready" });
      },
      configure: async (path, probe = {}) => {
        const saved = firstRunSetup.state.providers["codex-app-server"];
        if (codexAppServerCommand() === path && saved?.probe?.fingerprint === probe.fingerprint) return;
        codexAccounts.assertNoPendingLogin();
        if (await codexEnvironmentHasActiveSession(codexEnvironmentRegistry.current)) {
          throw new Error("此 Provider 正在执行，请结束后再更改程序。");
        }
        await codexRuntime.close();
      } },
    { id: "claude-sdk", name: "Claude Code", discover: resolveClaudeCommand,
      programDiscovery: new ProviderExecutableDiscovery({ budgetMs: 12000, perCandidateMs: 5000, maxCandidates: 8, preserveLegacySelection: true, candidates: claudeExecutableCandidates,
        controlledPath: () => process.env.CORPTIE_CLAUDE_PATH || null }),
      probe: createClaudeReplyProbe({ environment: async () => {
        await ensureCorptieClaudeRuntime({ environmentName, corptieHome: dataLocation.dataRoot, importAuthentication: false, bundledMemoryPath: bundledAgentMemoryPath });
        return claudeEnvironment();
      } }),
      prepare: async () => {
        await ensureCorptieClaudeRuntime({ environmentName, corptieHome: dataLocation.dataRoot, importAuthentication: false, bundledMemoryPath: bundledAgentMemoryPath });
        setProviderRuntimeReadiness("claude-sdk", { state: "ready" });
      },
      configure: async (path) => { await assertSetupPathChangeAllowed("claude-sdk", path); } },
    { id: "antigravity", name: "Google Antigravity", discover: discoverAntigravity,
      programDiscovery: new ProviderExecutableDiscovery({ candidates: () => [
        process.env.ANTIGRAVITY_COMMAND, ...externalCommandCandidates("agy")
      ].filter(Boolean).map(path => ({ path, source: "cli" })) }),
      probe: (path, options) => agentProviderRegistry.get("antigravity").probeSetupConnection({ ...options, executable: path }),
      configure: path => assertSetupPathChangeAllowed("antigravity", path) },
    { id: "openclacky", name: "OpenClacky",
      programDiscovery: new ProviderExecutableDiscovery({ budgetMs: 3000, perCandidateMs: 1000, maxCandidates: 8, preserveLegacySelection: true, candidates: () => [
        process.env.OPENCLACKY_COMMAND, resolveOpenClackyCommand(), ...externalCommandCandidates("openclacky")
      ].filter(Boolean).map(path => ({ path, source: "cli" })) }),
      probe: createOpenClackyReplyProbe({ environment: async () => {
        await ensureCorptieOpenClackyRuntime({ environmentName });
        return { ...process.env, HOME: corptieOpenClackyRuntimePaths.providerHome };
      } }),
      prepare: async () => {
        await ensureCorptieOpenClackyRuntime({ environmentName });
        openClackyManager.start();
        setProviderRuntimeReadiness("openclacky", { state: "ready" });
      },
      discover: () => resolveExternalCommand("openclacky", { environmentVariables: ["OPENCLACKY_COMMAND"], extraCandidates: [resolveOpenClackyCommand()] }),
      configure: async (path) => {
        await assertSetupPathChangeAllowed("openclacky", path);
        const current = firstRunSetup.command("openclacky", () => resolveExternalCommand("openclacky", {
          environmentVariables: ["OPENCLACKY_COMMAND"], extraCandidates: [resolveOpenClackyCommand()]
        }));
        if (current !== path) managedOpenClackyRuntime?.stop();
      } }
  ]
});
async function assertSetupPathChangeAllowed(providerId, path) {
  const saved = firstRunSetup.state.providers?.[providerId];
  const previous = saved?.configuredPath ?? (saved?.confirmed ? saved.path : null);
  if (previous === path) return;
  if (await domainStore.providerHasActiveRun(providerId)) {
    throw new Error("该执行引擎正在运行，请等待当前请求结束后再更改程序。");
  }
}

projectChatOperationService = new ProjectChatOperationService({
  store: domainStore,
  projectService,
  contextService: projectChatContextService,
  projectSessionStartApplicationService: {
    start: (command) => projectSessionStartApplicationService.start(command)
  },
  defaultProviderId: agentProviderRegistry.defaultProviderId
});
sessionCollaborationService = createSessionCollaborationComposition({
  store: domainStore,
  projectService,
  artifactService,
  collaborationCore,
  getProjectSessionStartApplicationService: () => projectSessionStartApplicationService,
  defaultProviderId: agentProviderRegistry.defaultProviderId
});
const { setProviderRuntimeReadiness, decorateSessionForClient } = createSessionReadinessProjection({
  store: domainStore, agentProviderRegistry, scheduleStateSyncPublish,
  readBindingProbe: () => sessionBindingReadinessProbe
});
const providerToolMaterializationPort = new RegistryToolMaterializationPort({
  registry: agentProviderRegistry
});
const toolHostMaterializationCoordinator = new ToolHostMaterializationCoordinator({
  store: domainStore,
  catalog: hostToolCatalog,
  providerPort: providerToolMaterializationPort,
  resolveBinding: (logicalSessionId, providerBindingId) => resolveToolHostBinding(
    logicalSessionId,
    providerBindingId
  ),
  onEvent: (type, payload) => emitEvent("ToolHostMaterializationObserved", { type, ...payload })
});
const publicToolMaterializationPort = new ToolMaterializationPort({
  coordinator: toolHostMaterializationCoordinator,
  resolveCurrentBinding: async (logicalSessionId) => {
    const logical = await domainStore.getLogicalSession(logicalSessionId);
    const bindingId = logical?.activeBinding?.bindingId ?? null;
    return bindingId ? resolveToolHostBinding(logicalSessionId, bindingId) : null;
  }
});
toolHostService = new ToolHostService({
  readCurrentEvidence: metadata => readCurrentDirectUserEvidence(domainStore, metadata),
  resolveInvocation: createAsyncSessionToolContextResolver(domainStore),
  registry: agentProviderRegistry,
  catalog: hostToolCatalog,
  coordinator: toolHostMaterializationCoordinator,
  materializationPort: publicToolMaterializationPort,
  skillMcpGateway,
  readSessionItem: (sessionId, itemId) => domainStore.getSessionItem(sessionId, itemId),
  recordRuntimeEvent: event => domainStore.recordSkillRuntimeEvent(event),
  requestRetiredChildDiscard: input => sessionCollaborationService.requestChildDiscard({ sessionId: input.scope.logicalSessionId,
    providerBindingId: input.scope.providerBindingId }, input.actorId, {
    childWorkerSessionId: input.arguments.child_worker_session_id, idempotencyKey: input.arguments.idempotency_key,
    artifactDisposition: input.arguments.artifact_disposition, stopRunning: input.arguments.stop_running,
    cancelStartup: input.arguments.cancel_startup,
    cancelIntegration: input.arguments.cancel_integration, inspectOnly: input.arguments.inspect_only
  })
});
// Artifact consumes only the approved provider-neutral positional Port. Tool
// Host keeps binding, generation, receipt, catalog, and Provider state internal.
toolMaterializationPort = publicToolMaterializationPort;
// Re-register the OpenClacky Provider after its runtime probe produces a fresh,
// honest capability snapshot. This is how the bridge handshake gates TOOL_HOST_ATTACH
// and WORKSPACE_TRANSITION: they are only declared after a healthy bridge confirms
// support, and never appear when the runtime is missing or outdated.
openClackyManager.onProbe = () => {
  agentProviderRegistry.refreshProvider(createOpenClackyProvider(openClackyManager, {
    attachTools: async (attachment) => openClackyToolHostAttachment(attachment),
    applyToolPlanAtTurnBoundary: applyOpenClackyToolPlanAtTurnBoundary,
    prepareWorkspaceTransition: (reference, input = {}) => switchOpenClackyProviderWorkspace(reference, input),
    readSessionUsage: async (reference) => (await domainStore.getSessionContextUsage(reference.sessionId))?.context ?? null,
    bindWorkspace: (input) => domainStore.readProviderWorkspaceProof(input),
    inspectWorkspaceBinding: (input) => domainStore.readProviderWorkspaceProof(input)
  }));
};

async function applyOpenClackyToolPlanAtTurnBoundary(binding, plan, request) {
  const metadata = {
    logicalSessionId: binding.logicalSessionId,
    providerBindingId: binding.providerBindingId,
    sessionId: binding.sessionId,
    sessionKind: binding.sessionKind,
    projectId: binding.projectId,
    workerSessionId: binding.workerSessionId
  };
  const providerAttachment = openClackyToolHostAttachment({
    actorId: binding.agentId,
    tools: plan.providerDefinitions,
    metadata
  });
  const confirmation = await openClackyManager.applyConfirmedToolHost(
    binding.providerSessionId,
    { actorId: binding.agentId, metadata, providerAttachment }
  );
  return appliedToolMaterializationReceipt({
    providerBindingId: binding.providerBindingId,
    providerCapabilityRevision: request.capabilityRevision,
    requestedVersion: request.requestedVersion,
    appliedCatalogVersion: request.catalogVersion,
    appliedDomains: request.appliedDomains,
    appliedExposurePlanHash: plan.exposurePlanHash,
    providerDefinitionsHash: plan.providerDefinitionsHash,
    providerContractHash: plan.providerContractHash,
    refreshMode: plan.refreshMode,
    providerRevision: confirmation.providerRevision,
    receiptId: confirmation.receiptId
  });
}

const {
  getTimelineReadPool, closeTimelineReadPool, getStoredSessionSnapshot,
  readSessionHistory, readSessionTimelineWindow
} = createSessionTimelineReader({ store: domainStore,
  readPaths: () => ({ dbPath: dataLocation.dbPath, configPath: dataLocation.configPath, dataRoot: dataLocation.dataRoot }),
  requireSessionReference: id => requireAsyncSessionReference(id, { storedRead: true }), decorateSessionForClient });
const { readSessionMessageReceipt, closeMessageReceiptReadPool } = createSessionMessageReceiptReader({
  getDatabasePath: () => dataLocation.dbPath
});
async function closeInteractiveReadPools() {
  await Promise.all([closeTimelineReadPool(), closeMessageReceiptReadPool()]);
}
const legacySessionHistoryRepairService = new LegacySessionHistoryRepairService({
  store: domainStore,
  resolveReference: requireAsyncSessionReference,
  importers: new Map(agentProviderRegistry.descriptors()
    .filter(({ id }) => agentProviderRegistry.supports(id, AGENT_PROVIDER_CAPABILITIES.TURN_HISTORY_RECONCILE))
    .map(({ id }) => [id, reference => agentProviderRegistry.invoke(id,
      AGENT_PROVIDER_CAPABILITIES.TURN_HISTORY_RECONCILE, reference)]))
});
publishedContexts = createPublishedSessionContexts({
  store: domainStore, catalogService: hostToolCatalog, sessionToolMetadata, toolHostService,
  resolveReference: id => requireAsyncSessionReference(id, { includeLogicalRoute: true, prepareMessage: true }),
  prepareMessage: ref => sessionApplicationService.resolveMessageContext(ref, { preparingOrdinary: true, directUserIntentContext: null }),
  prepareHistory: (ref, range) => sessionApplicationService.prepareProviderHistory(ref, range),
  published: id => contextPublished(id),
  retired: id => sessionContextReferenceService.maintainFileWatches(id, []),
  report: (error, sessionId) => logError("session.context-publication", error, { stage: "prepare", sessionId })
});
const sessionApplicationService = createSessionApplicationComposition({
  publishedContexts, resolvePublishedMentions: publishedContexts.resolveMentions,
  chatResourceService, turnObservability, erasureDirectory: () => join(dataLocation.layout.stateDirectory, "session-erasures"),
  readVerificationContext:id=>verificationBudgetService.contextForSession(id),
  store: domainStore, readSettings: () => storeSettings.settings(), agentProviderRegistry,
  sessionBindingRepository: { resolve: requireAsyncSessionReference, resolveBinding: requireAsyncSessionBinding }, toolHostService, toolMaterializationPort,
  requiredToolDomainsForSession,
  recoverSession: (input) => sessionRecoveryCoordinator.recover(input),
  requireSessionReference: requireAsyncSessionReference, projectChatContextService,
  resolveContextReferences: (sessionId, options) => sessionContextReferenceService.resolve(sessionId, options),
  artifactService, memoryRecallService, memoryTopicService, mcpAssignmentRevisionForAgent,
  resolveAssignedCapabilities: async (agentId, reference) => (await sessionAbilityPreferences.inspect(reference)).abilities
    .map(entry => ({ ...entry, enabled: entry.available && !entry.disabled })),
  ensureCollaborationAgentForSession, ensureLogicalRouteForProviderSession,
  sessionWithLogicalWorkspace, collaborationCore, emitEvent
});
observeSessionContextEvent = (context) => sessionApplicationService.observeSessionContextEvent(context);
const { interruptUnifiedSession, respondUnifiedSessionApproval, respondUnifiedSessionUserInput } = createSessionInteractionCommands({
  store: domainStore, requireSessionReference: requireAsyncSessionReference, sessionApplicationService, providerEventIngestion,
  handleCommittedProviderTerminalLifecycle, sendUnifiedSessionMessage, emitEvent, now,
  mcpInteractions, childTaskDiscard: () => projectService.childTaskDiscardService,coordinationDecisions:()=>coordinationDecisionService,
  holdLiveInterrupt: (...args) => holdLiveInterrupt(...args),
  pauseForUserInterrupt: (...args) => pauseForUserInterrupt(...args),
  liveInterruptTarget: (...args) => providerTurnResponseWatchdog?.interruptTarget(...args),
  onInterruptRequested: async (entry) => {
    const pause = ["user_interrupt", "parent_user_interrupt"].includes(entry.reason)
      ? domainStore.recordManualChildStop({ sessionId: entry.sessionId, turnId: entry.turnId, source: entry.source,
          pauseChecklist: entry.reason === "user_interrupt" }) : null;
    verificationBudgetService.cancelSession(entry.sessionId);
    mcpInteractions.cancelSession(entry.logicalSessionId, entry.turnId, { revokeGrants: true });
    skillMcpGateway.cancelSession(entry.logicalSessionId, entry.turnId);
    if (entry.turnId) void skillMcpGateway.endTurn(entry.logicalSessionId, entry.turnId, "Interrupt")
      .catch(error => logError("mcp.interrupt", error));
    if (entry.turnId) turnExecutionProbe?.request(entry);
    await pause;
  }
});
const { handleProviderResponseDelayed, handleProviderResponseTimeout } = createProviderResponseHandlers({
  store: domainStore, providerEventIngestion, sessionApplicationService,
  handleCommittedProviderTerminalLifecycle, now
});
providerTurnResponseWatchdog = new ProviderTurnResponseWatchdog({
  warningAfterMs: configuredProviderResponseDelay("CORPTIE_PROVIDER_RESPONSE_WARNING_MS", 20_000),
  timeoutAfterMs: configuredProviderResponseDelay("CORPTIE_PROVIDER_RESPONSE_TIMEOUT_MS", 120_000),
  resolveTurnLiveness: (providerId) => agentProviderRegistry.get(providerId).descriptor.metadata.turnLiveness,
  onDelayed: handleProviderResponseDelayed,
  onCheckRequested: (entry) => turnExecutionProbe?.request(entry),
  onTimeout: handleProviderResponseTimeout
});
turnExecutionProbe = createTurnExecutionProbe({ store: domainStore, registry: agentProviderRegistry,
  enabled: !developmentPreview,
  ingestion: providerEventIngestion,
  onRunning: (entry) => providerTurnResponseWatchdog.confirmRunning(entry),
  onUncertain: (entry) => handleProviderResponseDelayed({ ...entry, warningKind: "execution_unknown" }),
  onTerminal: handleCommittedProviderTerminalLifecycle, now });
// Re-arm only current unfinished turns after startup; no Provider history scan,
// model prompt, resume, or replay is performed here.
async function restoreTurnExecutionProbes() {
  let cursor = null;
  do {
    const page = await domainStore.readUnfinishedProviderTurnPage({ cursor, limit: 100 });
    for (const entry of page.entries) turnExecutionProbe.observe({ event: { ...entry, type: "turn.started" }, binding: entry });
    cursor = page.nextCursor;
  } while (cursor);
}

sessionRuntimeReleaseService = new SessionRuntimeReleaseService({
  store: domainStore,
  sessionService: sessionApplicationService
});
sessionRecoveryCoordinator = createSessionRecoveryComposition({
  withRouteWrite: (id, write) => sessionBindingReadinessProbe.withRouteWrite(id, write),
  store: domainStore, agentProviderRegistry, toolHostService,
  runBackgroundAgent: (input) => backgroundAgentService.run(input),
  sessionApplicationService, codexRuntime, prospectiveToolHostBinding,
  toolHostMaterializationCoordinator, emitEvent
});
const readSessionRuntimeEpoch = reference => agentProviderRegistry.get(reference.providerId).readinessEpoch?.(reference) ?? null;
sessionBindingReadinessProbe = new SessionBindingReadinessProbe({
  // Composition precedes Store.initialize(); restore only during startup
  // maintenance (or the first admitted request) after the Store is open.
  readRuntimeEpoch: readSessionRuntimeEpoch,
  ordinaryMessageEpoch: reference => domainStore.ordinaryMessageEpoch(reference),
  assertOrdinarySendAllowed: reference => domainStore.assertOrdinarySendAllowed(reference),
  observed: (id, logicalId) => clientDeviceGateway?.sessionSync?.hasLiveSubscription(id, logicalId),
  canWarm: reference => {
    const { session, logicalRoute } = reference.metadata;
    return !developmentPreview && !session.archived && !session.deletedAt && !session.deleting
      && logicalRoute?.activeBinding?.state === "active" && !logicalRoute.archived && !logicalRoute.deletedAt && !logicalRoute.deleting
      && agentProviderRegistry.supports(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE)
      && typeof session.superAgentEnabled === "boolean" && !sessionApplicationService.coordinationTurns.enabled(reference);
  },
  preparationLimits: { deferRestore: true },
  preparationPersistence: {
    read: () => domainStore.getRuntimeState("session-preparations/v1"),
    write: snapshot => domainStore.setRuntimeState("session-preparations/v1", snapshot)
  },
  resolveReference: async (sessionId, { prepareMessage = false } = {}) => {
    const load = async () => {
      const reference = await requireAsyncSessionReference(sessionId, { includeLogicalRoute: true, includeReadinessContract: true, prepareMessage });
      const epoch = domainStore.ordinaryMessageEpoch(reference);
      if (prepareMessage && epoch !== null && reference.preparedMessagePolicy && !reference.metadata.providerMetadata?.historyHandoff) {
        reference.ordinaryScopeEpoch = epoch;
        const snapshot = publishedContexts.current(reference);
        reference.waitingForContext = !snapshot;
        const scope = snapshot && await domainStore.readOrdinaryMessageScope(sessionId, false);
        if (scope) reference.ordinaryDispatch = { epoch, busy: scope.busy };
      }
      return { ...reference, readinessRuntimeEpoch: readSessionRuntimeEpoch(reference) };
    };
    return prepareMessage ? domainStore.prepareOrdinaryReference(load) : load();
  },
  probe: (sessionId, context, reference) => sessionApplicationService.probeBindingReadiness(sessionId, context, reference),
  recoverMissing: createAutomaticSessionRecovery({
    recover: async input => {
      const result = await sessionRecoveryCoordinator.recover(input);
      if (result.state === "committed") scheduleAgentWorkDrain(result.sessionId);
      return result;
    },
    resolveReference: id => sessionApplicationService.referenceFor(id)
  }),
  onChanged: (sessionId) => domainStore.touchSessionProjectionDependency(sessionId)
});

const projectInitializationService = createProjectInitializationComposition({
  worktreesRoot: gitWorkspaces.taskWorktreesRoot, transitionRuntime: workspaceTransitionRuntimeForLogicalSession,
  store: domainStore, projectService, sessionApplicationService, projectDiscussionService, agentProviderRegistry,
  getDefaultProviderId: () => resolveSessionProviderId(null, "projectChat")
});
platformOperationService = createPlatformOperationComposition({
  databaseStore: domainStore, settings: () => storeSettings.settings(), projectService, sessionApplicationService, artifactService,
  projectDiscussionService, agentProviderRegistry, projectInitializationService,
  collaborationCore, platformConfirmationService, sessionRuntimeReleaseService,
  listSessions: (input) => listGatewaySessions(input),
  startProjectSession: (command) => projectSessionStartApplicationService.start(command),
  launchAgentSession: (input) => launchAgentSession(input),
  getDefaultProviderId: () => agentProviderRegistry.defaultProviderId,
  emitEvent
});
const sessionContextReferenceService = new AsyncSessionContextReferenceService({
  store: domainStore,
  onChanged: change => detailServiceFor(domainStore, detailMigration).invalidate(change)
});
const knowledgeEffectDispatcher = new KnowledgeEffectDispatcher({
  store: domainStore,
  onMemorySourcesChanged: publishMemorySourceChanges,
  onContextReferencesChanged: sessionId => detailServiceFor(domainStore, detailMigration).invalidate({ resourceType: "reference", sessionId }),
  onError: error => console.warn("[knowledge-effects]", error.code ?? error.message)
});
let knowledgeEffectsTimer = null;
function drainKnowledgeEffects() {
  return knowledgeEffectDispatcher.drain().catch(error => {
    console.warn("[knowledge-effects]", error.code ?? error.message);
    return { processed: 0 };
  });
}
async function startKnowledgeEffects() {
  if (knowledgeEffectsTimer || knowledgeEffectDispatcher.closed) return;
  knowledgeEffectsTimer = setInterval(() => { void drainKnowledgeEffects(); }, 1000);
  knowledgeEffectsTimer.unref?.();
  return await drainKnowledgeEffects();
}
async function pauseKnowledgeEffects() {
  clearInterval(knowledgeEffectsTimer); knowledgeEffectsTimer = null;
  await Promise.all([knowledgeEffectDispatcher.pause(), artifactService.suspend()]);
}
async function resumeKnowledgeEffects() {
  await artifactService.resume(); knowledgeEffectDispatcher.resume();
  return startKnowledgeEffects();
}
async function closeKnowledgeEffects() {
  clearInterval(knowledgeEffectsTimer); knowledgeEffectsTimer = null;
  await knowledgeEffectDispatcher.close();
  await artifactService.close();
}
const foundationModelSettings = new FoundationModelSettings(dataLocation.dataRoot);
// The isolated demo has no account until the user configures one. Keep normal
// startup and recovery for other installations, including ordinary Development.
const shouldStartProvider = id => !showcase || firstRunSetup.isEnabled(id);
const backgroundAgentService = new BackgroundAgentService({
  getModelSettings: () => foundationModelSettings.value,
  isEnabled: () => !developmentPreview,
  registry: agentProviderRegistry,
  defaultProviderId: agentProviderRegistry.defaultProviderId,
  resolveProviderId: (provider) => resolveSessionProviderId(provider),
  resolveAgentContext: (agentId, { intent } = {}) => agentContextService.buildAgentContext(agentId, { intent }),
  onCompletionDelivery: async input => {
    const owner = await sessionMailbox.logical(input.recipientSessionId);
    return sessionMailbox.receiveEvent({ ...input, recipientSessionId: owner.logicalSessionId,
      authorization: { ...input.authorization, ownerLogicalSessionId: owner.logicalSessionId } });
  },
  onOperationEvent: (type, payload) => {
    emitEvent(type, payload);
    if (type === "BackgroundAgentCompleted" || type === "BackgroundAgentFailed") {
      console.info(`[background-agent-performance] ${JSON.stringify({ type, ...payload })}`);
    }
  }
});
memoryExtractor.classifyMany = createMemoryModelClassifier({ backgroundAgent: backgroundAgentService });
memoryExtractor.classifyLegacyMany = createLegacyMemoryClassifier({ backgroundAgent: backgroundAgentService });
memoryTopicService.classify = createMemoryTopicClassifier({ backgroundAgent: backgroundAgentService });
const initialMessageTitleService = new InitialMessageTitleService({ store: domainStore, backgroundAgent: backgroundAgentService, emitEvent });
const taskSummaryService = new TaskSummaryService({ store: domainStore, runtimeDirectory: () => dataLocation.layout.runtimeDirectory, backgroundAgent: backgroundAgentService,
  isEnabled: () => !developmentPreview && !studioSource && (foundationModelSettings.value.mode !== "default"
    || shouldStartProvider(backgroundAgentService.defaultProviderId)) });
skillRegistryService.setDiscoveryAssistant(createSkillPackageDiscoveryAssistant({
  backgroundAgent: backgroundAgentService
}));
const projectCodeProduction = createProjectCodeProductionComposition({
  store: domainStore, dataRoot: dataLocation.dataRoot, runIsolationCoordinator, backgroundAgentService,
  environmentName, emitEvent
});
projectCodeStartupReceipts = projectCodeProduction.projectCodeStartupReceipts;
const projectCodeIndexStore = projectCodeProduction.projectCodeIndexStore;
const projectCodeFreshnessMonitor = projectCodeProduction.projectCodeFreshnessMonitor;
const projectCodeRunIsolationPort = projectCodeProduction.projectCodeRunIsolationPort;
projectCodeApplicationService = projectCodeProduction.projectCodeApplicationService;
projectToolsetProduction = projectCodeProduction.projectToolsetProduction;
projectToolsetInitializer = projectCodeProduction.projectToolsetInitializer;
if (projectCodeProduction.runAuthorityResolver) {
  runIsolationAuthorityResolver = projectCodeProduction.runAuthorityResolver;
}
const {
  authenticatedSession: projectToolsetAuthenticatedSession,
  runIsolationOptions: projectToolsetRunIsolationOptions
} = createProjectToolsetAuthority({
  getRunIsolationCoordinator: () => runIsolationCoordinator,
  getProjectToolsetProduction: () => projectToolsetProduction,
  startupReceipts: projectCodeStartupReceipts,
  authorityResolver: { resolve: (...args) => runIsolationAuthorityResolver.resolve(...args) },
  requireSessionReference: requireAsyncSessionReference,
  store: domainStore
});
benchmarkControlPlane = createBenchmarkControlPlaneComposition({
  store: domainStore, artifactService, sessionApplicationService, turnObservability,
  runIsolationCoordinator, projectToolsetProduction,
  projectCodeStartupReceipts, projectCodeApplicationService
});
const {
  sessionWorkspaceCoordinator, sessionProviderSwitchCoordinator,
  sessionWorktrees, sessionWorkspaceOperations: composedSessionWorkspaceOperations
} = createSessionWorkspaceComposition({
  beginWorkspaceTransition,
  store: domainStore, databaseStore: domainStore, agentProviderRegistry, sessionBindingRepository: {resolve: requireAsyncSessionReference}, collaborationCore,
  ensureCollaborationAgentForSession, toolHostService, sessionApplicationService,
  codexRuntime, prospectiveToolHostBinding, toolHostMaterializationCoordinator,
  gitWorkspaces, workspaceInventory, emitEvent
});
sessionWorkspaceOperations = composedSessionWorkspaceOperations;
const { generateSessionCommitMessage, generateUnownedWorktreeCommitMessage } = createCommitMessageOperations({
  store: domainStore, sessionApplicationService, sessionBindingRepository: { resolve: requireAsyncSessionReference }, backgroundAgentService,
  assertWorkspaceRouteUsable
});
const { projectToolsetStatusForPath } = createProjectToolsetStatusReader({
  projectToolsets,
  readInitializationStatus: (...args) => projectToolsetInitializer.status(...args),
  getProduction: () => projectToolsetProduction,
  runtimeSourceIdentity
});
let worktreeAutoFollowService;
const repositoryWorktreeStatusReader = createRepositoryWorktreeStatusReader({
  store: domainStore, requireSessionReference: requireAsyncSessionReference, ensureLogicalRouteForProviderSession,
  projectToolsetAuthenticatedSession, projectToolsetStatusForPath,
  projectToolsets, gitWorkspaces, gitHubPushes,
  readAutoFollow: id => worktreeAutoFollowService?.state(id) ?? { enabled: false, status: "off" },
  readLatestJob: async (id, worktreeId) => {
    const job = await domainStore.getLatestWorktreeIntegrationJob(id, worktreeId);
    return job && ["awaiting_confirmation", "queued", "running", "paused", "failed", "cancellation_requested", "replanning"].includes(job.status)
      ? worktreeIntegrationJobService.get(job.id) : null;
  }
});
const { resolveRepositoryContext, performRepositoryDevelopmentServiceAction, performRepositoryWorkspaceAction } = createRepositoryActionHandlers({
  store: domainStore, gitWorkspaces, projectToolsets, gitCommitProtection, gitHubPushes,
  markdownCommitPolicy: new MarkdownCommitPolicyService({store:domainStore,gitWorkspaces,artifactService}),
  rebuildAndRestartRepositoryService, generateUnownedWorktreeCommitMessage,
  resolveRepositoryCommitProtection: (...args) => resolveRepositoryCommitProtection(...args)
});
const repositoryApplicationService = new RepositoryApplicationService({
  resolveRepository: resolveRepositoryContext,
  inspectWorkspaces: (repository, options = {}) => gitWorkspaces.repositoryStatusForPath(
    repository.mainPath,
    repository.id,
    options
  ),
  inspectWorkspacePushStatus: (_project, workspace) => gitHubPushes.status({
    workingDirectory: workspace.path
  }),
  inspectDevelopmentService: (repository) => projectToolsetStatusForPath(repository.mainPath),
  performDevelopmentServiceAction: performRepositoryDevelopmentServiceAction,
  performWorkspaceAction: performRepositoryWorkspaceAction
});
const { controlPlaneSnapshot, readControlPlaneEntity, presentWorkerSessionForClient, readControlPlaneSnapshotEnvelope, readControlPlaneChanges } = createControlPlaneProjection({
  store: domainStore, environmentName, decorateSessionForClient
});
const codexQuotaMonitor = createAccountQuotaMonitor({
  store: domainStore, providerId: "codex-app-server",
  ...(studioSource && { intervalMs: 60_000 }),
  currentScope: () => codexAccounts.state.accounts[codexEnvironmentRegistry.current.profileId]?.identity
    ?? codexRuntime.accountUsageScope(),
  fetchQuota: () => codexRuntime.readAccountRateLimits()
});
const codexOverview = createCodexQuotaOverview({ accounts: codexAccounts, monitor: codexQuotaMonitor, runtime: codexRuntime });
const engineSettings = new ProviderSettingsService({ setup: firstRunSetup, registry: agentProviderRegistry, readOnly: developmentPreview });
const { readSessionUsage, getGatewayUsage } = createSessionUsageReader({
  store: domainStore, sessionApplicationService, quotaMonitor: codexQuotaMonitor, readOnly: developmentPreview,
  publishTimeline: (sessionId) => clientDeviceGateway?.events.publishTimeline(sessionId),
  resetForecastForSession: (session) => session.external?.provider === "codex-app-server"
    ? codexResetForecastMonitor?.snapshot() ?? null : null
});
const { sessionDeletionPlan, sessionWorkspaceRecoveryStatus } = createSessionWorkspaceInspection({
  store: domainStore, gitWorkspaces, assertWorkspaceRouteUsable, createGitWorkspaceSnapshot
});
const taskWorkspaceService = new WorkerSessionWorkspaceService({
  store: domainStore,
  requireRepository: (repositoryId) => repositoryApplicationService.requireRepository(repositoryId),
  inspectRepository: (mainPath, repositoryId, options) => gitWorkspaces.repositoryStatusForPath(mainPath, repositoryId, options),
  ensureWorktree: (input) => gitWorkspaces.ensureWorkerSessionWorktreeForRepository(input),
  restoreMissingWorktree: (input) => gitWorkspaces.restoreMissingWorktree(input)
});
const { inspectWorkerSessionWorktree, removeWorkerSessionDeletionWorktree, reclaimWorkerSessionWorktree } = createTaskWorktreeOperations({
  store: domainStore, gitWorkspaces, repositoryApplicationService, emitEvent
});
const {
  commitMessageForRepositoryWorktree, resolveRepositoryCommitProtection,
  mergeRepositoryWorktree, restartRepositoryWorktree, commitRepositoryWorktree,
  prepareRepositoryWorktreeCommit, generateRepositoryWorktreeCommitMessage
} = createRepositoryWorktreeGitOperations({
  store: domainStore, gitWorkspaces, gitCommitProtection, projectToolsets,
  generateSessionCommitMessage, generateUnownedWorktreeCommitMessage,
  rebuildAndRestartRepositoryService, repositoryWorktreeStatus
});
const { readUnresolvedGitEffects, resolveGitEffect } = createRepositoryGitEffectRecovery({
  store: domainStore, gitWorkspaces
});
const { prepareGitHubPush, generateGitHubPushCommitMessage, confirmGitHubPush } = createSessionGitHubPushOperations({
  sessionApplicationService, gitHubPushes, projectWorkingDirectoryForSession,
  generateSessionCommitMessage, emitEvent
});
const { completeRepositoryWorktree, operateRepositoryWorktree } = createRepositoryWorktreeOperations({
  store: domainStore, gitWorkspaces, projectToolsets,
  deleteSession: (id, context) => sessionApplicationService.deleteSession(id, context),
  resolveRepositoryCommitProtection, commitMessageForRepositoryWorktree,
  rebuildAndRestartRepositoryService, emitEvent
});
const {
  taskDeletionService, taskExecutionOrchestrator: composedWorkerSessionExecutionOrchestrator,
  restartWorkerSessionForEntityRoutes, setWorkerSessionArchivedForEntityRoutes
} = createWorkerSessionExecutionComposition({
  store: domainStore, inspectWorkerSessionWorktree, removeWorkerSessionDeletionWorktree,
  sessionApplicationService, artifactService, emitEvent,
  projectService, sessionRuntimeReleaseService, sessionWorktrees,
  ensureWorkerSessionWorkspace,
  cancelWorkerSessionStartup: workerSessionId => projectSessionStartApplicationService.cancelForWorkerSessionDeletion(workerSessionId),
  cleanupWorkerSessionExecutionSpaces: (workerSessionId, operationId) =>
    projectSessionStartApplicationService.managedSandboxCoordinator?.cleanupForWorkerSessionDeletion(workerSessionId, operationId),
  cancelWorkerSessionIntegration: async (jobId, { actor, workerSessionId }) => {
    const job = await domainStore.getWorktreeIntegrationJob(jobId);
    if (!job) return;
    const task = await domainStore.getWorkerSession(workerSessionId);
    if (actor?.type === "parent_session" && job.projectId && job.projectId !== task?.project_id) throw Object.assign(new Error("集成作业不在当前项目。"), { code: "TASK_DELETE_FORBIDDEN" });
    return worktreeIntegrationJobService.cancel(jobId);
  }
});
taskExecutionOrchestrator = composedWorkerSessionExecutionOrchestrator;
const shadowSessionService = new ShadowSessionService({ store: domainStore,
  createSession: (...args) => createSessionThroughApplication(...args),
  deleteSession: id => sessionApplicationService.deleteSession(id, { source: "coordination-shadow-reclamation" }),
  recoverSession: async id => {
    const logical = await domainStore.getLogicalSession(id);
    const session = logical && await domainStore.getSession(logical.legacySessionId);
    return sessionRecoveryCoordinator.recover({ logicalSessionId: id, providerId: session?.provider,
      idempotencyKey: `shadow-binding-recovery:${id}:${logical?.routingVersion}`, reason: "SHADOW_BINDING_UNAVAILABLE" });
  }
});
scheduledSessionTaskService.executionOwner = async (id, actor) => ({
  ...await shadowSessionService.captureAutomationOwner(id, actor)
});
scheduledSessionTaskService.resolveRoute = async (id, task) => {
  const ownerId = await shadowSessionService.automationOwner(task);
  if (!ownerId) return resolveScheduledSessionRoute(id);
  const delegation = await shadowSessionService.forMain(ownerId);
  return resolveScheduledSessionRoute(delegation?.shadow_session_id ?? ownerId);
};
taskCoordinationService = new TaskCoordinationService({ store: domainStore, interrupt: interruptUnifiedSession,
  collaboration: sessionCollaborationService, shadow: shadowSessionService,
  mailbox: sessionMailbox, deletion: taskDeletionService });
sessionCollaborationService.taskCoordinationService = taskCoordinationService;
shadowSessionService.onRecovered = () => drainCoordinationEffects();
checklistContinuationService = new ExecutionChecklistContinuationService({ store: domainStore,
  checklists: executionChecklistService, mailbox: sessionMailbox,
  coordinator: taskCoordinationService, budget: verificationBudgetService, readOnly: developmentPreview });
coordinationDecisionService = new CoordinationDecisionService({ store: domainStore,
  shadow: shadowSessionService, mailbox: sessionMailbox, continuations: checklistContinuationService });
shadowSessionService.decisions = coordinationDecisionService;
shadowSessionService.continuations = checklistContinuationService;
shadowSessionService.checklists = executionChecklistService;
shadowSessionService.progress = taskCoordinationService.progress;
sessionApplicationService.goalCommand = input => executionChecklistService.goalCommand(input);
sessionApplicationService.coordinationTurns = new CoordinationTurnService({
  store: domainStore, registry: agentProviderRegistry, planner: backgroundAgentService,
  dispatch: taskCoordinationService, contextRead: contextReadService, artifacts: artifactService,
  checklists: executionChecklistService, continuations: checklistContinuationService,
  emitEvent, resolveReference: requireAsyncSessionReference
});
const coordinationRequestService = new CoordinationRequestService({ store: domainStore, nativeSession: sessionApplicationService,
  resolveMessage: async (reference, message) => ({ ...message,
    ...(message.files && { resolvedFiles: await chatResourceService.resolveFiles(reference, message.files) }),
    ...(message.audio && { audio: await chatResourceService.resolveAudio(reference, message.audio) }),
    images: await Promise.all((message.images ?? []).map(async image => {
    const stored = await chatResourceService.readImage(reference, image.managedPath);
    return { ...image, absolutePath: stored.path, mimeType: stored.mimeType };
  })) }),
  buildContext: (reference, message, source) => sessionApplicationService.resolveMessageContext(reference, { message, source }),
  turns: sessionApplicationService.coordinationTurns,
  createSession: (...args) => createSessionThroughApplication(...args),
  deleteSession: id => sessionApplicationService.deleteSession(id, { source: "coordination-request-reclamation" })
});
sessionApplicationService.coordinationRequests = coordinationRequestService;
sessionApplicationService.coordinationTurns.requests = coordinationRequestService;
taskCoordinationService.requests = coordinationRequestService;
taskCoordinationService.unresolvedReviewError = async mainId => await sessionApplicationService.coordinationTurns.reviewFailure(mainId);
projectService.controlCoordinationRequest = (mainId, requestId, action) => action === "cancel"
  ? coordinationRequestService.cancel(mainId, requestId) : coordinationRequestService.retry(mainId, requestId);
projectService.recoverCoordinationShadow = async mainId => {
  const result = await shadowSessionService.requestRecovery(mainId, { force: true });
  await shadowSessionService.recover(sessionMailbox, mainId);
  if (result) await sessionApplicationService.coordinationTurns.recoverPendingShadowReviews(null, mainId);
  await taskCoordinationService.scheduleReports();
  return { recovered: Boolean(result), shadow: await shadowSessionService.summary(mainId) };
};
projectService.setSessionMode = (...args) => sessionApplicationService.coordinationTurns.setSessionMode(...args);
projectService.assertCoordinationCanEnable = task => sessionApplicationService.coordinationTurns.assertCanEnable(task);
projectService.onCoordinationChanged = async workerSessionId => {
  await sessionApplicationService.coordinationTurns.policyChanged(workerSessionId);
  await taskCoordinationService.handleModeChanged(workerSessionId);
  const task = await domainStore.getWorkerSession(workerSessionId);
  const main = task?.legacy_session_id && await domainStore.getLogicalSessionByLegacySessionId(task.legacy_session_id);
  if (main) await coordinationRequestService.migrateQueued(main.logicalSessionId);
};
({ projectSessionStartupCoordinator, projectSessionStartApplicationService } = createProjectSessionStartupComposition({
  store: domainStore, readDataRoot: () => dataLocation.dataRoot, projectService, agentProviderRegistry, sessionApplicationService,
  forkContextForWorkerSession: (workerSessionId) => sessionForkService.contextForWorkerSession(workerSessionId),
  prepareConversationForkWorkspace: (...args) => prepareConversationForkWorkspace(...args),
  ensureWorkerSessionWorkspace,
  createProviderProjectSession: (input) => createProviderProjectSession(input),
  requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
  admitReliableSessionMessage: (...args) => sessionMessageOperation.admitReliableMessage(...args),
  repositoryApplicationService, gitWorkspaces,
  projectCodeApplicationService, resolveSessionProviderId, emitEvent, taskDeletionService
}));
const { sessionForkService, prepareConversationForkWorkspace } = createSessionForkOperations({
  store: domainStore, layout: () => dataLocation.layout, agentProviderRegistry, sessionApplicationService, projectService,
  projectSessionStartApplicationService, chatResourceService, collaborationCore,
  createSessionThroughApplication: (...args) => createSessionThroughApplication(...args),
  emitEvent, createForkWorktree,
  cleanupArtifactCommitHook: cleanupRepositoryArtifactCommitHook
});
const { repositoryWorktreeIntegrationService, worktreeIntegrationJobService } = createWorktreeIntegrationServices({
  store: domainStore, settings: () => storeSettings.settings(), repositoryApplicationService, gitWorkspaces, gitHubPushes, gitCommitProtection,
  projectService, artifactService, agentProviderRegistry, startPreparedProjectSession,
  admitReliableSessionMessage: (...args) => sessionMessageOperation.admitReliableMessage(...args),
  reclaimConflictWorkerSession: job => taskDeletionService.requestConflictCleanup(job),
  stopConflictWorkerSession: job => taskDeletionService.stopIntegrationConflictSession(job),
  emitEvent, presentWorkerSessionForClient,
  authorizeAutomaticFollow: job => worktreeAutoFollowService?.authorizes(job) ?? false
});
worktreeAutoFollowService = new WorktreeAutoFollowService({
  store: domainStore, readDetail: id => repositoryWorktreeStatusReader.worktreeDetail(id, { forAutoFollow: true }), jobs: worktreeIntegrationJobService,
  readHead: path => gitWorkspaces.gitOutput(path, ["rev-parse", "--verify", "HEAD"]),
  onEvent: emitEvent
});
let childArtifactReadPool = null;
childTaskDeliveryService = new ChildTaskDeliveryService({ store: domainStore, gitWorkspaces,
  jobs: worktreeIntegrationJobService, artifactService, deletionService: taskDeletionService,
  prepareProtection: path => gitCommitProtection.resolve(path), onEvent: emitEvent,
  readChildArtifacts: input => {
    childArtifactReadPool ??= new ChildArtifactReadPool({ dbPath: domainStore.dbPath,
      configPath: domainStore.configPath, dataRoot: domainStore.dataRoot });
    return childArtifactReadPool.readChildArtifacts(input);
  }
});
const childDeliveryApprovalService = new ChildDeliveryApprovalService({store:domainStore,childDelivery:childTaskDeliveryService});
projectService.childTaskDeliveryService = childTaskDeliveryService;
shadowSessionService.deliverChild = workerSessionId => childTaskDeliveryService.requestShadowDelivery(workerSessionId);
const childTaskReclamationService = new ChildTaskReclamationService({ store: domainStore,
  artifacts: artifactService, resources: chatResourceService,
  beforePurge: workerSessionId => checklistContinuationService.recordDeliveredChild(workerSessionId) });
worktreeIntegrationJobService.authorizeShadowDelivery = async id => {
  try { await childTaskDeliveryService.assertAuthority(id); return true; }
  catch { return false; }
};
let coordinationEffects = null, coordinationStart = null;
function startCoordinationEffects() {
  if (developmentPreview || coordinationEffects) return coordinationStart;
  const dispatcher = new CoordinationEffectDispatcher({ store: domainStore,
    onCapacity: () => setImmediate(() => drainCoordinationEffects().catch(error => logError("coordination.effect.drain",error))),
    onError: (error, effect) => effect
      ? logError("coordination.effect", error, { kind: effect.kind, effectId: effect.effectId })
      : logError("coordination.effect.poll", error),
    handlers: {
      "queue.wake": ({ sessionId, operationId, drainOnly }) => operationId || drainOnly
        ? scheduleAgentWorkDrain(sessionId, null, operationId) : tickAgentWorkQueue(),
      "queue.move": ({ args }) => moveRuntimeQueuedWork(...args),
      "queue.forget": ({ sessionId, operationId }) => forgetRuntimeQueuedWork(sessionId, operationId),
      "runtime.work_event": async ({ type, work }) => {
        await scheduledSessionTaskService.handleAgentWorkEvent(type, work);
        await taskCoordinationService.onRuntimeEvent(type, { task: work });
        await checklistContinuationService.onRuntimeEvent(type, { task: work, sessionId: work.sessionId });
      },
      "progress.refresh": ({ batchId }) => taskCoordinationService.progress.refresh(batchId),
      "checklist.reconcile": ({ planId }) => checklistContinuationService.reconcile(planId),
      "checklist.recover": ({ after }) => checklistContinuationService.recover(after),
      "decision.recover": ({ mainId, after }) => coordinationDecisionService.recoverLegacy(mainId, after),
      "coordination.reports": () => taskCoordinationService.flushReports(),
      "coordination.dispatch": ({ dispatchId }) => taskCoordinationService.runDispatch(dispatchId),
      "coordination.turn_terminal": ({ reference, turnId, status }) => handleCommittedProviderTerminalLifecycle({
        event: { ...reference, type: `turn.${status}`, turnId, source: "host-coordination" }
      }),
      "coordination.request": input => coordinationRequestService.executeRequestEffect(input),
      "coordination.request_reclaim": input => coordinationRequestService.executeReclaimEffect(input),
      "coordination.request_interrupt": input => coordinationRequestService.executeInterruptEffect(input),
      "coordination.request_recover": ({ after }) => coordinationRequestService.recover(after),
      "coordination.request_cancel_page": ({ mainId }) => coordinationRequestService.cancelForMain(mainId),
      "shadow.recover": ({ mainId, ...settings }) => shadowSessionService.requestRecovery(mainId, settings),
      "shadow.create": (input, claim) => shadowSessionService.executeCreationEffect(input, claim),
      "shadow.delete": input => shadowSessionService.executeDeletionEffect(input),
      "shadow.requests": ({ mainId, cursor }) => shadowSessionService.recoverRequests(sessionMailbox, mainId, cursor),
      "shadow.deliver_child": input => childTaskDeliveryService.executeShadowDeliveryEffect(input),
      "verification.interrupt": input => verificationBudgetService.executeInterruptEffect(input),
      "verification.cancel_process": ({ instructionId }) => verificationBudgetService.cancelProcess(instructionId),
      "verification.resume": ({ instructionId }) => verificationBudgetService.resumeBudget(instructionId),
      "child.delivery": (input, claim) => childTaskDeliveryService.executeDeliveryEffect(input, claim),
      "integration.answer": input => worktreeIntegrationJobService.resumeConflictAnswer(input),
      "child.shadow_blocked": async ({ operationId, revision, updatedAt }) => {
        const operation = await childTaskDeliveryService.repository.getOperation(operationId);
        if ((operation?.state === "blocked" || waitingForConflictRepair(operation)) &&
            (updatedAt ? operation.updatedAt === updatedAt : operation.revision === revision)) {
          await shadowSessionService.deliveryBlocked(operation, sessionMailbox);
        }
      },
      "child.reclaim": input => childTaskReclamationService.executeEffect(input),
      "child.purge_page": ({ workerSessionId }) => childTaskReclamationService.purgePage(workerSessionId)
    }
  });
  coordinationEffects = dispatcher;
  coordinationStart = (async () => {
    try {
      await handleCommittedProviderTerminalLifecycle.recover();
      if (dispatcher.closed) return;
      await dispatcher.start();
      if (!dispatcher.closed) handleCommittedProviderTerminalLifecycle.start();
    } catch (error) {
      if (coordinationEffects === dispatcher) coordinationEffects = null;
      await dispatcher.close();
      throw error;
    } finally {
      coordinationStart = null;
    }
  })();
  return coordinationStart;
}
async function drainCoordinationEffects() {
  if (developmentPreview || !coordinationEffects?.poller) return;
  return coordinationEffects.drain();
}
async function closeCoordinationEffects(final = false) {
  const dispatcher = coordinationEffects; coordinationEffects = null;
  const stopTerminal = final ? handleCommittedProviderTerminalLifecycle.close() : handleCommittedProviderTerminalLifecycle.pause();
  await Promise.all([dispatcher?.close(), stopTerminal, coordinationStart]);
  const pool = childArtifactReadPool; childArtifactReadPool = null;
  await pool?.close();
}
projectService.childDeliveryApprovalService = childDeliveryApprovalService;
async function syncSessionChannelDeliveriesIntoAgentWorkQueue() {
  let after = 0;
  do {
    const page = await domainStore.command("synchronizeChannelDeliveryQueue", [{ after, limit: 100 }]);
    after = page.nextCursor;
  } while (after);
}
const { resolveSessionChannelRequest } = createCollaborationConfirmationCommands({
  collaborationCore, sessionChannelService, sessionCollaborationService, emitEvent,
  syncSessionChannelDeliveriesIntoAgentWorkQueue
});
const {
  continuePendingWorkspaceTransition, continuePendingProviderSwitch,
  enqueueWorkspaceContinuationSafely, reconcileMovedWorkspaceRoutes
} = createPostTurnWorkspaceOperations({
  store: domainStore, workspaceTransitionRuntimeForLogicalSession, sessionBindingRepository: { resolve: requireAsyncSessionReference },
  sessionProviderSwitchCoordinator, workspaceContinuationCoordinator,
  emitEvent
});
const { createSessionThroughApplication } = createSessionCreationOperation({
  store: domainStore, sessionApplicationService, sessionForkService, sessionTitleReservations,
  desiredToolDomainIds, assertDirectory, emitEvent, sendUnifiedSessionMessage
});
const {
  createProviderProjectSession, launchAgentSession, launchFirstRunSession, launchProjectChatSession,
  ensureProjectChatSession, reconcileProjectChatsAtStartup
} = createEntitySessionLaunchers({
  store: domainStore, projectService, collaborationCore, projectChatContextService, projectDiscussionService,
  agentProviderRegistry, environmentName, resolveSessionProviderId, createSessionThroughApplication
});
const { listGatewaySessions, listGatewaySessionPage, describeGatewaySession, listGatewayWorkspaces } = createGatewayInventoryReader({
  store: domainStore, settings: () => storeSettings.settings(), decorateSessionForClient, now
});
const feishuGateway = new FeishuGatewayManager({
  store: domainStore,
  listSessions: listGatewaySessions,
  describeSession: describeGatewaySession,
  listWorkspaces: async () => permittedGatewayWorkspaces(await listGatewayWorkspaces(),storeSettings),
  createSession: createGatewaySession,
  getSnapshot: getUnifiedSessionSnapshot,
  getUsage: getGatewayUsage,
  sendMessage: sendUnifiedSessionMessage,
  interruptSession: interruptUnifiedSession,
  respondToApproval: respondUnifiedSessionApproval,
  respondToCollaborationConfirmation: resolveSessionChannelRequest
});

const {
  registerRuntimeQueuedWork, forgetRuntimeQueuedWork, moveRuntimeQueuedWork, contextPublished,
  admitActiveUserMessage, holdLiveInterrupt, pauseForUserInterrupt, setMessageQueuePaused, receiveLiveProviderEvent, withLiveQueueRemoval, releaseLiveReceiptWait, closeLiveWrites, runtimeQueuePosition, liveAdmissionForEvent, drainAgentWork, tickAgentWorkQueue
} = createRuntimeAgentWorkQueue({
  maintenance,
  hasDispatchContext: ref => {
    const context = publishedContexts.current(ref);
    return Boolean(context) && domainStore.ordinaryDispatchEpoch(context) !== null;
  },
  store: domainStore, collaborationCore, sessionChannelService, channelMailbox, sessionMailbox,
  publishLiveTerminal: stateSyncPublisher.publishLiveTerminal,
  providerDispatchDecision: (item, session) => {
    const id = session?.external?.provider;
    return !id || firstRunSetup.isEnabled(id) ? { allowed: true }
      : { allowed: false, code: "PROVIDER_DISABLED", kind: "paused", message: "执行引擎已关闭，排队请求已暂停。" };
  },
  inspectCollaborationSession,
  scheduleAgentWorkDrain, dispatchSessionChannelDelivery, sendUnifiedSessionMessage,
  syncSessionChannelDeliveriesIntoAgentWorkQueue
});
async function cancelQueuedUserMessage(sessionId, operationId, endReceiptWait = false) {
  if (endReceiptWait) return cancelStoredUserMessage(sessionId, operationId, true);
  const routed = sessionBindingReadinessProbe.activeReference(sessionId)?.sessionId ?? sessionId;
  return withLiveQueueRemoval(routed, operationId, () => cancelStoredUserMessage(sessionId, operationId, false));
}

async function cancelStoredUserMessage(sessionId, operationId, endReceiptWait) {
  const reference = await requireAsyncSessionReference(sessionId);
  const request = !endReceiptWait && await domainStore.getCoordinationRequestForUserOperation(operationId);
  if (request) {
    if (request.main_session_id !== reference.logicalSessionId)
      throw Object.assign(new Error("Message is no longer queued."), {code:"SESSION_BUSY"});
    return coordinationRequestService.cancel(reference.logicalSessionId, request.request_id, true);
  }
  const routedSessionId = reference.sessionId;
  const command = { sessionId: routedSessionId, operationId };
  const task = endReceiptWait ? await domainStore.endMessageReceiptWait(command) : await domainStore.cancelQueuedUserMessage(command);
  if (!task) {
    const error = new Error(endReceiptWait ? "消息状态已变化，或会话中仍有执行，请刷新后查看。" : "This message is no longer queued.");
    error.code = "SESSION_BUSY";
    throw error;
  }
  if (endReceiptWait) releaseLiveReceiptWait(routedSessionId, operationId);
  forgetRuntimeQueuedWork(routedSessionId, operationId);
  if (!endReceiptWait) emitEvent("AgentWorkCompleted", { sessionId: routedSessionId, task }, {
    sessionId: routedSessionId, source: task.source
  });
  scheduleAgentWorkDrain(routedSessionId);
  return task;
}

async function withdrawUserMessage(sessionId, messageId) {
  const routed = sessionBindingReadinessProbe.activeReference(sessionId)?.sessionId ?? sessionId;
  return withLiveQueueRemoval(routed, messageId, () => withdrawStoredUserMessage(sessionId, messageId));
}

async function withdrawStoredUserMessage(sessionId, messageId) {
  const routedSessionId = (await requireAsyncSessionReference(sessionId)).sessionId;
  const result = await withdrawUnreceivedUserMessage(domainStore, routedSessionId, messageId);
  forgetRuntimeQueuedWork(routedSessionId, messageId);
  const task = await domainStore.getAgentTask(messageId);
  if (task) emitEvent("AgentWorkCompleted", { sessionId: routedSessionId, task }, { sessionId: routedSessionId, source: task.source });
  scheduleAgentWorkDrain(routedSessionId);
  return result;
}

async function deleteUserMessage(sessionId, messageId) {
  return deleteUnreceivedUserMessage(domainStore, (await requireAsyncSessionReference(sessionId)).sessionId, messageId);
}

const codexSessionCreator = createCodexSessionCreator({
  collaborationCore, codexRuntime, resolvedNewCodexRuntimeConfig, loadCodexModels,
  collaborationThreadOptionsWithAgentContext,
  codexAppServerSessionCapabilities
});

function now() {
  return new Date().toISOString();
}

const providerSessionRouteBootstrap = createProviderSessionRouteBootstrap({
  store: domainStore, inspectGitWorkspace,
  defaultWorkspacePath, normalizeSessionId, codexPermissionsForSession
});
const sessionProviderAttachments = createSessionProviderAttachments({
  store: domainStore, collaborationCore, ensureCollaborationAgentForSession,
  sessionToolMetadata, toolHostService, projectChatContextService
});







async function ensureLogicalRouteForProviderSession(session, providerId, options = {}) {
  return providerSessionRouteBootstrap.ensureLogicalRouteForProviderSession(session, providerId, options);
}

async function ensureLogicalRouteForCodexSession(session, appServerResponse = null) {
  return providerSessionRouteBootstrap.ensureLogicalRouteForCodexSession(session, appServerResponse);
}
async function commitManagedCodexWorkspaceRoute(event) {
  return managedProviderSessionProjection.commitManagedCodexWorkspaceRoute(event);
}




function errorStatus(error, fallback = 400) {
  return Number.isInteger(error?.statusCode) ? error.statusCode : fallback;
}

function sessionTitleErrorPayload(error, extra = {}) {
  return {
    error: error.message,
    code: error.code ?? null,
    suggestedTitle: error.suggestedTitle ?? null,
    ...extra
  };
}


function getProductEventPublisher() {

  productEventPublisher ??= createProductEventPublisher({
    getStore: () => domainStore,
    eventLog, sseClients, now, waitForFollowups: runtimeFollowups.idle,
    reconcileDispatch: (type, payload) => taskCoordinationService.onRuntimeEvent(type, payload),
    onCommittedEvent: (type, payload, options = {}) => {
      const runtimePayload = options.sessionId ? { ...payload, sessionId: options.sessionId } : payload;
      projectSessionAutomation?.onWorkEvent(type,runtimePayload.task);
      const services = [];
      if (acceptsBudgetEvent(type)) services.push(verificationBudgetService);
      if (acceptsChecklistEvent(type, runtimePayload)) services.push(checklistContinuationService);
      if (acceptsChildDeliveryEvent(type)) services.push(childTaskDeliveryService);
      if (acceptsCoordinationEvent(type, runtimePayload)) services.push(taskCoordinationService);
      for (const service of services) {
        if (service === taskCoordinationService && isDispatchExecutionEvent(type, payload)) continue;
        runtimeFollowups.run(() => service?.onRuntimeEvent(type, runtimePayload))
          .catch(error => logError("product-event.followup", error, { type }));
      }
    },
    getClientDeviceGateway: () => clientDeviceGateway,
    invalidateDetail: (type, payload, sessionId) => detailServiceFor(domainStore, detailMigration).invalidateProductEvent(type, payload, sessionId),
    scheduleStateSyncPublish: () => scheduleStateSyncPublish(),
    requestWorkerSessionSummary: (workerSessionId) => taskSummaryService.request(workerSessionId),
    notifySessionEventListeners: (event) => notifySessionEventListeners(event),
    publishDshSessionEvent: (event) => dshLivePublisher.publishSessionEvent(event),
    handleScheduledWorkEvent: (type, task) => scheduledSessionTaskService.handleAgentWorkEvent(type, task),
    reconcileConflictResolutionSession: (sessionId) => worktreeIntegrationJobService.reconcileConflictResolutionSession(sessionId),

  });
  return productEventPublisher;
}

function emitEvent(type, payload, options = {}) {
  return getProductEventPublisher().emitEvent(type, payload, options);
}








function upsertManagedCodexSession(session, preferredAgentId = null) {
  return managedProviderSessionProjection.upsertManagedCodexSession(session, preferredAgentId);
}

function ensureCollaborationAgentForSession(session, preferredAgentId = null) {
  return managedProviderSessionProjection.ensureCollaborationAgentForSession(session, preferredAgentId);
}


async function claudeRuntimeOptionsForSession(providerSessionId) {
  return sessionProviderAttachments.claudeRuntimeOptionsForSession(providerSessionId);
}

async function collaborationThreadOptionsForSession(sessionId, options = {}) {
  return sessionProviderAttachments.collaborationThreadOptionsForSession(sessionId, options);
}
async function workspaceTransitionRuntimeForLogicalSession(logical) {
  return resolveWorkspaceTransitionRuntime(logical?.activeBinding?.providerId, {
    "codex-app-server": {
      manager: workspaceTransitionManager,
      loadOptions: () => collaborationThreadOptionsForSession(logical?.legacySessionId)
    },
    "claude-sdk": { manager: claudeWorkspaceTransitionManager },
    openclacky: { manager: openClackyWorkspaceTransitionManager }
  });
}

function requiredToolDomainsForSession(context = {}) {
  return resolveSessionToolDomainRequirements(context, {
    projectCodeRecommendationEnabled: PROJECT_CODE_MODEL_RECOMMENDATION_ENABLED
  });
}

function withProjectChatCodexContext(options, metadata) {
  return sessionProviderAttachments.withProjectChatCodexContext(options, metadata);
}

function withProjectChatClaudeContext(options, metadata) {
  return sessionProviderAttachments.withProjectChatClaudeContext(options, metadata);
}
async function readStoredSessionConversation(sessionId) {
  return (await domainStore.getItems(sessionId, 500)).flatMap((item) => {
    if (item.type === "userMessage") return [{ role: "user", text: item.text }];
    if (item.type === "agentMessage") return [{ role: "assistant", text: item.text }];
    return [];
  });
}

async function readStoredSessionTimeline(sessionId) {
  return domainStore.getItems(sessionId, 500);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


function normalizeSessionId(id) {
  return id;
}

function requestedProviderId(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  // 先走统一的 Session Provider id 规范化（覆盖 codex / claude / claude_code 等别名）。
  const resolved = resolveSessionProviderId(normalized, "chat");
  if (resolved) return resolved;
  return normalized;
}

function titleFromPrompt(prompt) {
  const compact = prompt.replace(/\s+/g, " ").trim();
  if (!compact) {
    return "New Codex task";
  }
  return compact.length > 64 ? `${compact.slice(0, 61)}...` : compact;
}

function codexApprovalPolicyForCli(approvalPolicy) {
  return approvalPolicy === "ask-risky" ? "on-request" : approvalPolicy;
}


async function createGatewaySession(input = {}) {
  const providerId = input.agent === "claude" ? "claude-sdk" : "codex-app-server";
  return createSessionThroughApplication(providerId, input, { source: "feishu" });
}


function prepareCodexProviderSessionInput(input = {}) {
  return prepareCodexLaunchInput(input, {
    defaults: normalizeNewSessionDefaults(storeSettings.settings().newSessionDefaults),
    normalizeSandbox: normalizeCodexSandbox,
    normalizeApprovalPolicy: normalizeCodexApprovalPolicy
  });
}

function prepareClaudeProviderSessionInput(input = {}) {
  return prepareClaudeLaunchInput(input, {
    defaults: normalizeNewSessionDefaults(storeSettings.settings().newSessionDefaults),
    normalizeSandbox: normalizeCodexSandbox,
    normalizeApprovalPolicy: normalizeCodexApprovalPolicy
  });
}

// Normalize display tags, historical aliases and registry IDs at the composition boundary.
function resolveSessionProviderId(provider, scene = "task") {
  const normalized = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const requested = normalized || creationSelection(storeSettings.settings().newSessionDefaults, scene).providerId || "";
  return agentProviderRegistry.resolveId(requested, { useDefault: requested === "" });
}

async function startPreparedProjectSession(input) {
  return startPreparedProjectSessionWithAuthority(input, {
    store: domainStore, projectService, projectSessionStartApplicationService
  });
}

async function createCodexProviderSession(input = {}, { runtimeWarmup } = {}) {
  return codexSessionCreator.create(input, null, runtimeWarmup);
}



// Recovery stabilization is Provider-neutral orchestration. The Codex-specific
// proof requirement lives in the adapter; see ProviderSessionLifecycle.
function stabilizeCodexRecoverySession(reference, context = {}) {
  return providerSessionLifecycle.stabilizeRecoverySession(reference, context);
}

// Execution preparation is Provider-neutral orchestration. The Codex-specific
// resume/permission protocol lives in the adapter; see ProviderSessionLifecycle.
function prepareCodexProviderExecution(reference, context = {}) {
  return providerSessionLifecycle.prepareExecution(reference, context);
}


async function getUnifiedSessionSnapshot(sessionId) {
  // Snapshot reads are strictly local and read-only. Provider callbacks
  // materialize state before publishing wake events.
  return getStoredSessionSnapshot(sessionId);
}


async function requireAsyncSessionReference(sessionId, options) {
  return resolveActiveSessionReference(domainStore, agentProviderRegistry, sessionId, options);
}

async function requireAsyncSessionBinding(sessionId, bindingId) {
  return resolveHistoricalSessionReference(domainStore, sessionId, bindingId);
}

// Turn-change review/undo is Provider-neutral orchestration. Only the stored
// item normalisation knows the Provider id; see ProviderSessionLifecycle.
function manageCodexTurnChanges(reference, turnId, action, context) {
  return providerSessionLifecycle.manageTurnChanges(reference, turnId, action, context);
}


const sessionMessageOperation = createSessionMessageOperation({
  maintenance, sessionAbilityPreferences,
  store: domainStore, requireSessionReference: id => requireAsyncSessionReference(id, {includeLogicalRoute: true}), agentProviderRegistry, sessionChannelService,
  resolveSessionChannelRequest, collaborationCore,
  sessionBindingReadinessProbe, sessionApplicationService, emitEvent, publishSessionItem, now,
  decorateSessionForClient, chatResourceService, providerTurnResponseWatchdog,
  readDeviceMessageGrant: deviceId => {
    if (!clientDeviceGateway) throw Object.assign(new Error("Device authority unavailable."), {
      code: "DEVICE_AUTH_REQUIRED", dispatchState: "not_sent"
    });
    return clientDeviceGateway.authority.messageGrantRevision(deviceId);
  },
  onTurnAccepted: (entry) => turnExecutionProbe.observe({ event: { ...entry, type: "turn.started" }, binding: entry }),
  ensureCollaborationAgentForSession, admitActiveUserMessage, registerRuntimeQueuedWork,
  runtimeQueuePosition, publishProviderEventOutbox, scheduleAgentWorkDrain,
  stopChildren: createParentChildStop({store:domainStore, readOnly:developmentPreview, interrupt:interruptUnifiedSession,
    notifyChild: child => emitEvent("WorkerSessionChanged",{action:"child-paused-by-user",entity:child})}),
  scheduleMemoryExtraction: (sessionId, reason) => memoryExtractionScheduler.request(sessionId, reason)
});

async function sendUnifiedSessionMessage(sessionId, input, source = { type: "desktop" }, options = {}) {
  return sessionMessageOperation.sendUnifiedSessionMessage(sessionId, input, source, options);
}

function assertSessionRecoveryMessageBoundary(reference) {
  return sessionMessageOperation.assertSessionRecoveryMessageBoundary(reference);
}


function scheduleAgentWorkDrain(sessionId, latencyTrace = null, operationId = null) {
  if (operationId) registerRuntimeQueuedWork(sessionId, operationId);
  queueMicrotask(() => {
    logSessionMessageLatency(latencyTrace, "queue_drain_dispatched");
    drainAgentWork(sessionId).catch((error) => {
      logError("agent-project.drain", error, { sessionId, stage: "drain" });
      console.error(`[agent-project] session=${sessionId} drain failed: ${error.message}`);
    });
  });
}





function configuredProviderResponseDelay(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}




function unifiedErrorStatus(error) {
  if (["SESSION_NOT_FOUND", "REPOSITORY_NOT_FOUND", "WORKSPACE_NOT_FOUND", "AGENT_PROVIDER_NOT_FOUND"].includes(error.code)) return 404;
  if (["INVALID_REPOSITORY_ACTION", "INVALID_READ_SEQUENCE", "UNSUPPORTED_REASONING_LEVEL"].includes(error.code)) return 400;
  if (["INVALID_MESSAGE", "NO_ACTIVE_RUN", "SESSION_BUSY", "SESSION_NOT_READY", "UNSUPPORTED_COMMAND", "CAPABILITY_UNSUPPORTED"].includes(error.code)) return 409;
  return 502;
}



async function switchCodexProviderWorkspace(reference, input = {}) {
  return providerWorkspaceSwitches.switchCodexProviderWorkspace(reference, input);
}

async function switchClaudeProviderWorkspace(reference, input = {}) {
  return providerWorkspaceSwitches.switchClaudeProviderWorkspace(reference, input);
}

async function switchOpenClackyProviderWorkspace(reference, input = {}) {
  return providerWorkspaceSwitches.switchOpenClackyProviderWorkspace(reference, input);
}

async function commitManagedClaudeWorkspaceRoute(event) {
  return claudeNotificationReceiver.commitManagedClaudeWorkspaceRoute(event);
}

function handleClaudeProviderEventSafely(event) {
  return claudeNotificationReceiver.handleClaudeProviderEventSafely(event);
}

async function handleClaudeTurnSettledSafely(event) {
  return claudeNotificationReceiver.handleClaudeTurnSettledSafely(event);
}

// Session restart is Provider-neutral orchestration: it re-binds the workspace
// route at a Turn boundary. See ProviderSessionLifecycle.
function restartCodexProviderSession(reference, context = {}) {
  return providerSessionLifecycle.restartSession(reference, context);
}

async function switchSessionWorkspace(sessionId, targetWorktreeId, transitionId = undefined, continuationPrompt = undefined) {
  return sessionWorkspaceCoordinator.switchWorkspace(sessionId, {
    targetWorkspaceId: targetWorktreeId,
    transitionId,
    continuationPrompt
  });
}


async function switchSessionProvider(sessionId, providerId, transitionId = undefined, expectedRoutingVersion = undefined) {
  return sessionProviderSwitchCoordinator.switchProvider(sessionId, {
    providerId,
    transitionId,
    expectedRoutingVersion
  });
}


async function mergeSessionWorktreeBeforeDeletion(sessionId, plan) {
  const logical = await domainStore.getLogicalSessionByLegacySessionId(sessionId);
  if (!logical?.activeBinding) throw new Error("The Session no longer has an active workspace route.");
  const commitMessage = plan.hasUncommittedChanges
    ? await generateSessionCommitMessage(sessionId, plan)
    : null;
  return gitWorkspaces.mergeSessionWorktreeIntoMain({
    logicalSessionId: logical.logicalSessionId,
    commitMessage
  });
}

function projectWorkingDirectoryForSession(sessionId) {
  return repositoryWorktreeStatusReader.projectWorkingDirectoryForSession(sessionId);
}

async function projectToolsetStatus(sessionId) {
  return repositoryWorktreeStatusReader.projectToolsetStatus(sessionId);
}


async function rebuildAndRestartRepositoryService(workingDirectory, executionRoot = undefined) {
  return repositoryWorktreeStatusReader.rebuildAndRestartRepositoryService(workingDirectory, executionRoot);
}

async function repositoryWorktreeStatus(sessionId, options) {
  return repositoryWorktreeStatusReader.repositoryWorktreeStatus(sessionId, options);
}

async function ensureWorkerSessionWorkspace(input) {
  return taskWorkspaceService.ensure(input);
}



const persistentRuntimeLifecycle = createPersistentRuntimeLifecycle({
  chatResourceService,memoryExtractionScheduler,memoryTopicService,
  dshLivePublisher, taskSessionProjection, codexChoiceProjection,
  turnObservability, runtimeActivity, stateSyncPublisher, scheduledSessionTaskService,
  getResetForecastMonitor: () => codexResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime,
  claudeManager: claudeProviderRuntime.manager,
  closeTimelineReadPool: closeInteractiveReadPools, domainStore, activateStoredBackendLogging,
  pauseDomainEffects: () => Promise.all([closeCoordinationEffects(), pauseKnowledgeEffects()]),
  waitForFollowups: () => backendStoreReady && !developmentPreview && runtimeFollowups.idle(),
  resumeDomainEffects: async () => { await resumeKnowledgeEffects(); await startCoordinationEffects(); }
});

function inspectDataRootMigrationBlockers() {
  return persistentRuntimeLifecycle.inspectDataRootMigrationBlockers();
}

async function quiescePersistentRuntime() {
  await mcpRegistryService.secretStore.pause?.();
  try { return await persistentRuntimeLifecycle.quiescePersistentRuntime(); }
  catch (error) { mcpRegistryService.secretStore.resume?.(); throw error; }
}

async function resumePersistentRuntime() {
  mcpRegistryService.secretStore.resume?.();
  return persistentRuntimeLifecycle.resumePersistentRuntime();
}

function trackStartupMaintenance(promise) {
  return runtimeActivity.trackMaintenance(promise);
}

const handleCollaborationRoutes = createCollaborationHttpRoutes({
  collaborationCore, sessionCollaborationV2Enabled, sessionCollaborationService,
  sessionChannelService, emitEvent, resolveSessionChannelRequest,
  notifyChannelRecipient: id => sessionMailbox.notify(id), syncSessionChannelDeliveriesIntoAgentWorkQueue,
  sessionWorkspaceOperations, memoryOperationService, skillRegistryService, reportWorkerSessionAcceptanceForAgent,
  sessionContextReferenceService, scheduledSessionTaskService,
  scheduledSessionHttpActor, scheduledSessionHttpLogicalSessionId
});

const handleEntityRoutes = createEntityHttpRoutes({
  repositoryApplicationService,
  readSettings: () => storeSettings.settings(), projectInitializationService,
  projectService, hubService, collaborationRouter, memoryExtractor, memoryRecallService,
  memoryLifecycleService, assistantService, projectSessionStartApplicationService,
  agentProviderRegistry, launchAgentSession, projectDiscussionService, ensureProjectChatSession,
  requestedProviderId, createSessionThroughApplication, backgroundAgentService,
  skillRegistryService, inspectWorkerSessionWorktree, reclaimWorkerSessionWorktree, taskDeletionService,
  restartWorkerSessionForEntityRoutes, setWorkerSessionArchivedForEntityRoutes, taskExecutionOrchestrator,
  childDeliveryApprovalService, sessionTitleReservations, emitEvent
});

const backendHttpPorts = Object.freeze({
  get projectService() { return projectService; },
  get readSessionMessageReceipt() { return readSessionMessageReceipt; },
  get detailWritesAllowed() { return detailMigration.detailWritesAllowed; },
  get detailActionService() { return detailActionService; },
  get clientDeviceGateway() { return clientDeviceGateway; },
  get maintenance() { return maintenance; },
  get sendJson() { return sendJson; },
  get developmentPreview() { return developmentPreview; },
  get clientCapabilities() { return clientCapabilities; },
  get historyReadable() { return historyReadable; },
  get stateReadable() { return stateReadable; },
  get backendStoreReady() { return backendStoreReady; },
  get schemaMigration() { return schemaMigrationStatus; },
  get databaseSchemaVersion() { return databaseSchemaVersion; },
  get schemaUpgradeId() { return schemaUpgradeId; },
  get store() { return domainStore; },
  get storeSettings() { return storeSettings; },
  get dataLocation() { return dataLocation; },
  get dshDatabase() { return domainStore; },
  get readWorkerSessionCollaborationEdges() { return () => domainStore.readWorkerSessionCollaborationEdges(); },
  get rejectDevelopmentPreviewWrite() { return rejectDevelopmentPreviewWrite; },
  get agentProviderRegistry() { return agentProviderRegistry; },
  get taskSummaryService() { return taskSummaryService; },
  get readJson() { return readJson; },
  get rejectUnavailableStoreRequest() { return rejectUnavailableStoreRequest; },
  get dataRootMigrationCoordinator() { return dataRootMigrationCoordinator; },
  get handleSceneHttpRequest() { return handleSceneHttpRequest; },
  get sceneService() { return sceneService; },
  get handleBackendRestartHttpRequest() { return handleBackendRestartHttpRequest; },
  get shutdown() { return shutdown; },
  get handlePlatformConfirmationHttpRequest() { return handlePlatformConfirmationHttpRequest; },
  get platformConfirmationService() { return platformConfirmationService; },
  get errorStatus() { return errorStatus; },
  get handleSessionToolHttpRequest() { return handleSessionToolHttpRequest; },
  get collaborationCore() { return collaborationCore; },
  get toolHostService() { return toolHostService; },
  get executionChecklistService() { return executionChecklistService; },
  get verificationBudgetService() { return verificationBudgetService; },
  get sessionMailbox() { return sessionMailbox; },
  get sessionToolMetadata() { return sessionToolMetadata; },
  get handleCollaborationRoutes() { return handleCollaborationRoutes; },
  get handleArtifactHttpRequest() { return handleArtifactHttpRequest; },
  get artifactService() { return artifactService; },
  get handleBenchmarkHttpRequest() { return handleBenchmarkHttpRequest; },
  get benchmarkControlPlane() { return benchmarkControlPlane; },
  get handleCodeTaskObservabilityHttpRequest() { return handleCodeTaskObservabilityHttpRequest; },
  get turnObservability() { return turnObservability; },
  get handleSshWorkspaceHttpRequest() { return handleSshWorkspaceHttpRequest; },
  get getSshWorkspaceServices() { return getSshWorkspaceServices; },
  get handleMcpRegistryHttpRequest() { return handleMcpRegistryHttpRequest; },
  get mcpRegistryService() { return mcpRegistryService; },
  get computerUsePreset() { return computerUsePreset; },
  get mcpSessionAvailabilityService() { return mcpSessionAvailabilityService; },
  get emitEvent() { return emitEvent; },
  get handleEntityRoutes() { return handleEntityRoutes; },
  get handleDshHttpRequest() { return handleDshHttpRequest; },
  get sessionApplicationService() { return sessionApplicationService; },
  get taskDeletionService() { return taskDeletionService; },
  get listGatewaySessions() { return listGatewaySessions; },
  get readStoredSessionConversation() { return readStoredSessionConversation; },
  get readStoredSessionTimeline() { return readStoredSessionTimeline; },
  get now() { return now; },
  get createSessionThroughApplication() { return createSessionThroughApplication; },
  get publishDshPromptStart() { return publishDshPromptStart; },
  get sendUnifiedSessionMessage() { return sendUnifiedSessionMessage; },
  get cancelQueuedUserMessage() { return cancelQueuedUserMessage; },
  get deleteUserMessage() { return deleteUserMessage; },
  get publishDshPromptFailure() { return publishDshPromptFailure; },
  get handleBackendHealthHttpRequest() { return handleBackendHealthHttpRequest; },
  get projectCodeIndexStore() { return projectCodeIndexStore; },
  get projectCodeRunIsolationPort() { return projectCodeRunIsolationPort; },
  get projectCodeApplicationService() { return projectCodeApplicationService; },
  get projectCodeFreshnessMonitor() { return projectCodeFreshnessMonitor; },
  get handleSettingsReadHttpRequest() { return handleSettingsReadHttpRequest; },
  get handleProviderModelsHttpRequest() { return handleProviderModelsHttpRequest; },
  get unifiedErrorStatus() { return unifiedErrorStatus; },
  get handleSettingsUpdateHttpRequest() { return handleSettingsUpdateHttpRequest; },
  get codexRuntime() { return codexRuntime; },
  get handleFeishuHttpRequest() { return input => handleFeishuHttpRequest({...input, store:domainStore}); },
  get feishuGateway() { return feishuGateway; },
  get handleSessionTimelineHttpRequest() { return args => handleSessionTimelineHttpRequest({ ...args, store: domainStore, coordinationProgress: taskCoordinationService.progress }); },
  get getStoredSessionSnapshot() { return getStoredSessionSnapshot; },
  get getTimelineReadPool() { return getTimelineReadPool; },
  get readSessionUsage() { return readSessionUsage; },
  get quotaMonitor() { return codexQuotaMonitor; },
  get readSessionHistory() { return readSessionHistory; },
  get readSessionTimelineWindow() { return readSessionTimelineWindow; },
  get publishStateChangesIfNeeded() { return publishStateChangesIfNeeded; },
  get handleSessionInteractionHttpRequest() { return handleSessionInteractionHttpRequest; },
  get userMessageCommandSource() { return userMessageCommandSource; },
  get chatResourceService() { return chatResourceService; },
  get requireSessionReference() { return requireAsyncSessionReference; },
  get interruptUnifiedSession() { return interruptUnifiedSession; },
  get handleChoiceParserTestHttpRequest() { return handleChoiceParserTestHttpRequest; },
  get parseChoiceStageWithConfiguredParser() { return parseChoices; },
  get handleProviderSetupHttpRequest() { return handleProviderSetupHttpRequest; },
  get firstRunSetup() { return firstRunSetup; },
  get handleRepositoryWorkspaceHttpRequest() { return handleRepositoryWorkspaceHttpRequest; },
  get repositoryApplicationService() { return repositoryApplicationService; },
  get repositoryWorktreeIntegrationService() { return repositoryWorktreeIntegrationService; },
  get worktreeIntegrationJobService() { return worktreeIntegrationJobService; },
  get handleSessionCollectionHttpRequest() { return input => handleSessionCollectionHttpRequest({ ...input, store: domainStore }); },
  get sessions() { return sessions; },
  get listGatewaySessionPage() { return listGatewaySessionPage; },
  get requestedProviderId() { return requestedProviderId; },
  get sessionForkService() { return sessionForkService; },
  get sessionTitleErrorPayload() { return sessionTitleErrorPayload; },
  get handleSessionOrganizationHttpRequest() { return input => handleSessionOrganizationHttpRequest({ ...input, store: domainStore }); },
  get normalizeSessionId() { return normalizeSessionId; },
  get archiveStoredSession() { return archiveStoredSession; },
  get sessionRuntimeReleaseService() { return sessionRuntimeReleaseService; },
  get upsertManagedCodexSession() { return upsertManagedCodexSession; },
  get handleSessionRecoveryHttpRequest() { return input => handleSessionRecoveryHttpRequest({...input, store:domainStore}); },
  get sessionRecoveryCoordinator() { return sessionRecoveryCoordinator; },
  get handleSessionGitHttpRequest() { return handleSessionGitHttpRequest; },
  get prepareGitHubPush() { return prepareGitHubPush; },
  get generateGitHubPushCommitMessage() { return generateGitHubPushCommitMessage; },
  get confirmGitHubPush() { return confirmGitHubPush; },
  get repositoryWorktreeStatus() { return repositoryWorktreeStatus; },
  get setWorktreeAutoFollow() { return (id, input) => worktreeAutoFollowService.set(id, input); },
  get mergeRepositoryWorktree() { return mergeRepositoryWorktree; },
  get prepareRepositoryWorktreeCommit() { return prepareRepositoryWorktreeCommit; },
  get generateRepositoryWorktreeCommitMessage() { return generateRepositoryWorktreeCommitMessage; },
  get commitRepositoryWorktree() { return commitRepositoryWorktree; },
  get completeRepositoryWorktree() { return completeRepositoryWorktree; },
  get operateRepositoryWorktree() { return operateRepositoryWorktree; },
  get restartRepositoryWorktree() { return restartRepositoryWorktree; },
  get readUnresolvedGitEffects() { return readUnresolvedGitEffects; },
  get resolveGitEffect() { return resolveGitEffect; },
  get handleSessionToolsetHttpRequest() { return handleSessionToolsetHttpRequest; },
  get projectToolsetStatus() { return projectToolsetStatus; },
  get projectWorkingDirectoryForSession() { return projectWorkingDirectoryForSession; },
  get projectToolsetAuthenticatedSession() { return projectToolsetAuthenticatedSession; },
  get projectToolsetInitializer() { return projectToolsetInitializer; },
  get projectToolsets() { return projectToolsets; },
  get projectToolsetRunIsolationOptions() { return projectToolsetRunIsolationOptions; },
  get handleSessionMutationHttpRequest() { return handleSessionMutationHttpRequest; },
  get sessionDeletionPlan() { return sessionDeletionPlan; },
  get reserveSessionTitle() { return reserveSessionTitle; },
  get deleteSessionWithOptionalMerge() { return deleteSessionWithOptionalMerge; },
  get mergeSessionWorktreeBeforeDeletion() { return mergeSessionWorktreeBeforeDeletion; },
  get gitWorkspaces() { return gitWorkspaces; },
  get handleSessionExecutionHttpRequest() { return handleSessionExecutionHttpRequest; },
  get sessionBindingReadinessProbe() { return sessionBindingReadinessProbe; },
  get handleSessionWorkspaceHttpRequest() { return input => handleSessionWorkspaceHttpRequest({ ...input, store: domainStore, requireSessionReference: requireAsyncSessionReference }); },
  get ensureLogicalRouteForProviderSession() { return ensureLogicalRouteForProviderSession; },
  get createGitWorkspaceSnapshot() { return createGitWorkspaceSnapshot; },
  get reconcileMovedWorkspaceRoutes() { return reconcileMovedWorkspaceRoutes; },
  get sessionWorkspaceRecoveryStatus() { return sessionWorkspaceRecoveryStatus; },
  get switchSessionWorkspace() { return switchSessionWorkspace; },
  get recoverableAgentWorkDir() { return recoverableAgentWorkDir; },
  get ensureAgentWorkDir() { return ensureAgentWorkDir; },
  get handleSessionTurnHttpRequest() { return handleSessionTurnHttpRequest; },
  get handleStateSyncHttpRequest() {
    return input => handleStateSyncHttpRequest({
      ...input, store: domainStore,
      onStreamReady: () => stateSyncPublisher.scheduleStateSyncPublish()
    });
  },
  get eventLog() { return eventLog; },
  get sseClients() { return sseClients; },
  get stateSyncService() { return stateSyncService; },
  get attachLiveState() { return stateSyncPublisher.attachLiveState; },
  get stateSyncClients() { return stateSyncClients; },
  get sessionStateDiagnostics() { return sessionStateDiagnostics; },
  get writeStateSyncFrame() { return writeStateSyncFrame; },
});

function route(request, response) {
  return routeBackendHttpRequest(request, response, backendHttpPorts).catch(error => {
    logError("backend.http", error, { stage: "route" });
    if (!response.headersSent) sendJson(response, error.statusCode ?? 500, { error: error.message, code: error.code });
    else response.destroy();
  });
}

let nextHttpConnectionId = 0;
const server = http.createServer(route);
server.on("connection", socket => {
  const connectionId = ++nextHttpConnectionId;
  const startedAt = Date.now();
  socket.on("error", error => console.warn("[http-connection-error]", JSON.stringify({
    timestamp:new Date().toISOString(),connectionId,code:error.code ?? "SOCKET_ERROR"
  })));
  socket.on("close", hadError => {
    if(hadError) console.warn("[http-connection-close]", JSON.stringify({
      timestamp:new Date().toISOString(),connectionId,hadError,
      durationMs:Date.now()-startedAt,bytesRead:socket.bytesRead,bytesWritten:socket.bytesWritten
    }));
  });
});
server.on("request", request => {
  request.once("aborted",()=>console.warn("[http-request-aborted]",JSON.stringify({
    timestamp:new Date().toISOString(),method:request.method,
    traceId:String(request.headers["x-corptie-message-trace-id"] ?? "").slice(0,128)
  })));
});

// DSH 前端实时事件下行通道（WebSocket downlink）：/api/events.mux 与 /api/events.host。
// 这两个 WebSocket 的「onOpen」是 DSH 前端严格就绪握手的组成部分——不建立则前端
// 陷入 reconnecting 死循环。最小实现：完成握手后保持连接打开（downlink-only）。
server.on("upgrade", (request, socket, head) => {
  if (request.url === "/api/session-sync" || /^\/client\/v1\/hosts\/[a-f0-9-]{36}\/api\/session-sync$/.test(request.url)) {
    if (clientDeviceGateway) clientDeviceGateway.upgrade(request, socket, head);
    else socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    return;
  }
  const handled = handleDshWebSocketUpgrade({ request, socket, head });
  if (!handled) {
    // 非 DSH 路径的升级请求：销毁 socket，避免悬挂。
    socket.destroy();
  }
});

// The loopback transport is the fixed-cost application connection boundary.
// Store migration and every data-dependent initialization happen only after
// the port is accepting health/SSE requests; other APIs return an explicit,
// retryable initialization state until their local authority is ready.
await new Promise((resolve, reject) => {
  const onError = (error) => {
    server.off("listening", onListening);
    reject(error);
  };
  const onListening = () => {
    server.off("error", onError);
    resolve();
  };
  server.once("error", onError);
  server.once("listening", onListening);
  server.listen(port, "127.0.0.1");
});
console.log(`Corptie backend (${environmentName}) transport listening on http://127.0.0.1:${port}`);


// SQLite schema work is synchronous inside a connection. Run it in a Worker so
// a large production database cannot starve the already-open health/SSE
// transport. The main-thread Store opens only after the migration lock is
// released and skips the already-completed schema pass.
const developmentFixtureMarker = join(dataLocation.layout.stateDirectory, "development-fixtures-v1.json");
const shouldSeedDevelopmentFixtures = environmentName === "development"
  && !developmentPreview
  && process.env.CORPTIE_DEVELOPMENT_FIXTURES === "1"
  && !pathExists(developmentFixtureMarker);
const backendDataRootOwnership = await BackendDataRootOwnership.acquire({
  stateDirectory: dataLocation.layout.stateDirectory,
  environment: environmentName,
  port
});
startupStage("ownership");
// Name the step that actually happens next: the stored stage is what the stall
// watchdog reports, and a wait on the migration Worker must not be attributed
// to the ownership handshake that already finished.
startupStage("migration");
let lastMigrationStep = null;
const migratedDatabase = await migrateStoreOffMainThread({
  dbPath: dataLocation.dbPath,
  configPath: dataLocation.configPath,
  dataRoot: dataLocation.dataRoot
}, progress => {
  if (progress.operationId) schemaUpgradeId = progress.operationId;
  if (!developmentPreview) schemaMigrationStatus = {
    active: true,
    phase: progress.phase,
    sourceVersion: progress.sourceVersion,
    targetVersion: progress.targetVersion,
    completed: progress.completed,
    total: progress.total,
    // `step` and `progressSeq` exist so an observer can prove the pass is still
    // moving inside a single phase. The installer's health gate waits on these
    // instead of a wall clock; clients that only know the coarse counters
    // ignore them.
    step: progress.step ?? null,
    progressSeq: progress.progressSeq ?? null
  };
  // Phase transitions are the only visible sign of life while a migration runs
  // synchronously in its Worker; without them a stalled pass is invisible.
  const step = progress.step ? `${progress.phase}.${progress.step}` : progress.phase;
  if (step !== lastMigrationStep) {
    lastMigrationStep = step;
    console.info("[backend-startup]", JSON.stringify({
      stage: `migration.${step}`, completed: progress.completed, total: progress.total,
      elapsedMs: Math.round(performance.now() - startupBegin)
    }));
  }
});
// Any state left here means the worker emitted progress; the pass is over now.
databaseSchemaVersion = migratedDatabase.schemaVersion;
schemaUpgradeId = migratedDatabase.operationId ?? null;
schemaMigrationStatus = null;
startupStage("migrated");
await domainStore.initialize({ dbPath: dataLocation.dbPath, configPath: dataLocation.configPath, dataRoot: dataLocation.dataRoot, config: dataLocation.config, defaultProviderId: agentProviderRegistry.defaultProviderId,
  readRuntimeConfiguration: () => ({ config: dataLocation.config, defaultProviderId: agentProviderRegistry.defaultProviderId }) });
startupStage("domainWorkersReady");
if (!developmentPreview) await projectInitializationService.git.initialize();
await sessionChannelService.initializePendingRequests();
await domainStore.initializeReliableMessageSchema();
startupStage("reliableMessageSchema");
if (!developmentPreview) await dataRootMigrationCoordinator.initialize();
if (!developmentPreview) await sessionApplicationService.replaySessionErasures();
domainStore.conversationPersistence = new ConversationPersistence(domainStore, {
  directory: dataLocation.explicitPaths ? undefined : dataLocation.layout.stateDirectory + "/PendingMessages",
  activeReference: id => sessionBindingReadinessProbe.activeReference(id)
});
await domainStore.conversationPersistence.restore();
historyReadable = true;
startupStage("historyReadable");
// Reconcile exact, durably queued package/Keychain cleanup after a prior crash.
void mcpRegistryService.initializeCredentials().then(() => mcpRegistryService.drainCleanup()).catch(() => {});
const mcpCleanupInterval = setInterval(() => {
  void mcpRegistryService.initializeCredentials().then(() => mcpRegistryService.drainCleanup()).catch(() => {});
}, 5 * 60 * 1000);
mcpCleanupInterval.unref();

domainStore.setStateDirtyListener(impact => {
  if (impact.projection) scheduleStateSyncPublish();
  if (impact.knowledgeEffects && !developmentPreview && backendStoreReady) void drainKnowledgeEffects().catch(error => logError("knowledge.effects", error));
  if (impact.coordinationEffects && !developmentPreview && backendStoreReady) void drainCoordinationEffects().catch(error => logError("coordination.effects", error));
});
domainStore.setTimelineDirtyListener(({ items, ...change }) => {
  sessionContextReferenceService.referencedTimelineChanged(change.sessionId, id => publishedContexts.sourceChanged(id));
  if (items?.length && !developmentPreview) feishuGateway.forwardUpdate(change.sessionId, items);
  return scheduleTimelineChangePublish(change);
});
if (!developmentPreview) {
  // Yield the single writer between batches. The durable cursor survives restarts.
  const drainAudit = async () => {
    let delay = 1000;
    try {
      if (backendStoreReady && domainStore.writerIdle && await domainStore.hasDispatchAuditWork() && domainStore.writerIdle) {
        await domainStore.projectDispatchAudit();
        delay = 25;
      }
    } catch (error) { logError("memory.dispatch-audit", error); }
    setTimeout(drainAudit, delay).unref();
  };
  setTimeout(drainAudit, 1000).unref();
}
// Resource registration is independent of desktop dependencies and never starts
// an input service. Read-only Development snapshots retain their existing data.
if (!developmentPreview && desktopRuntime().supported) {
  const builtin = builtinComputerUseConfig(dataLocation.dataDir);
  await mkdir(builtin.cwd, { recursive: true, mode: 0o700 });
  await domainStore.ensureBuiltinComputerUse(builtin);
  startupStage("builtinComputerUse");
}
// Skills, including the built-in collaboration protocol, are resolved through
// the Session-authorized gateway. Native Provider scanners must never see a
// second copy, so historical mirrors and the retired Claude plugin are purged.
for (const skill of await domainStore.listRegistrySkills()) {
  if (!/^skill:[a-zA-Z0-9-]+$/.test(skill.skillId)) continue;
  for (const root of [corptieCodexRuntimePaths.skillsDir, corptieClaudeRuntimePaths.legacyPluginSkillsDir]) {
    await rm(join(root, skill.skillId), { recursive: true, force: true });
  }
}
await rm(join(corptieCodexRuntimePaths.skillsDir, "corptie-collaboration"), { recursive: true, force: true });
await rm(dirname(corptieClaudeRuntimePaths.legacyPluginSkillsDir), { recursive: true, force: true });
startupStage("skillRegistryPurge");

if (!developmentPreview) await domainStore.reconcileInterruptedSkillInstallations();
startupStage("skillInstallReconcile");
detailServiceFor(domainStore, detailMigration);
await providerRuntimeSettings.initialize();
startupStage("providerRuntimeSettings");
await firstRunSetup.initialize();
startupStage("firstRunSetup");
await codexEnvironmentRegistry.initialize();
startupStage("codexEnvironment");
await codexAccounts.initialize();
startupStage("codexAccounts");
if (studioSource && !firstRunSetup.state.providers?.["codex-app-server"]) {
  const setup = firstRunSetup.state;
  await firstRunSetup.save({ ...setup, defaultProviderId: "codex-app-server",
    providers: { ...setup.providers, "codex-app-server": { enabled: true, configuredPath: studioCommand } } });
}
if (firstRunSetup.state.defaultProviderId) {
  agentProviderRegistry.defaultProviderId = firstRunSetup.state.defaultProviderId;
  backgroundAgentService.defaultProviderId = firstRunSetup.state.defaultProviderId;
  projectChatOperationService.defaultProviderId = firstRunSetup.state.defaultProviderId;
  sessionCollaborationService.defaultProviderId = firstRunSetup.state.defaultProviderId;
}
if (!developmentPreview) {
  const drainSessionErasures = createSessionErasureRecovery({
    store: domainStore, deleteSession: (id, context) => sessionApplicationService.deleteSession(id, context), logError
  });
  wakeSessionErasures = () => void drainSessionErasures().catch(error => logError("session.erasure", error));
  wakeSessionErasures();
  setInterval(wakeSessionErasures, 30000).unref();
}
await seedDevelopmentFixtures({
  store: domainStore,
  now, marker: developmentFixtureMarker,
  enabled: shouldSeedDevelopmentFixtures,
  cleanupLegacySkills: environmentName === "development" && !developmentPreview
});
detailServiceFor(domainStore, detailMigration).coordinationState = (scope, state) =>
  sessionApplicationService.coordinationTurns.describeState({ sessionId: scope.session.id,
    providerId: agentProviderRegistry.resolveId(scope.providerId, { useDefault: true }) }, state);
detailServiceFor(domainStore, detailMigration).configureBusinessPorts(createDetailBusinessReadPorts({
  databaseStore: domainStore, references: sessionContextReferenceService, artifacts: artifactService,
  schedules: scheduledSessionTaskService, observability: turnObservability,
  providerRegistry: agentProviderRegistry, verificationBudgetService,
  readWorktree: id => repositoryWorktreeStatusReader.worktreeDetail(id)
}));
detailActionService = createLocalDetailBusinessActionService({ commandAPI: new ClientSessionAPI({ store: domainStore, messageStore: domainStore }), projectService, store: domainStore, databaseStore: domainStore,
  documentService: detailServiceFor(domainStore, detailMigration),
  resolveSession: requireAsyncSessionReference, references: sessionContextReferenceService,
  artifacts: artifactService, schedules: scheduledSessionTaskService, observability: turnObservability, verificationBudgetService });
detailServiceFor(domainStore, detailMigration).configureBusinessActionRegistry(detailActionService.registry);

await initializeBackendStoreReadiness({
  storeSettings, databaseStore: domainStore, runIsolationCoordinator, runIsolationDataRoot,
  developmentPreview,
  artifactService, cleanupArtifactCommitHook: cleanupRepositoryArtifactCommitHook, chatResourceService,
  collaborationCore, readControlPlaneSnapshotEnvelope, readControlPlaneChanges, stateRevision: () => domainStore.readClientStateRevision(),
  runtimeActivity,
  activateStoredBackendLogging,
  onStateSyncReady: (service) => {
    stateSyncService = service;
    stateReadable = true;
    startupStage("stateReadable");
  },
  onResetForecastMonitorReady: (monitor) => { codexResetForecastMonitor = monitor; },
  onStage: stage => startupStage(`readiness.${stage}`)
});
if (!developmentPreview) {
  startupStage("contentRecovery");
  await artifactService.ensureContentRecovery();
}
startupStage("startupSessions");
await activateStartupSessions({
  developmentPreview,
  publishProviderEventOutbox, workspaceContinuationCoordinator,
  providerEventPublisher, feishuGateway, taskSummaryService,
  seedSessions, runtimeActivity,
  enableMockSessions: process.env.CORPTIE_ENABLE_MOCK_SESSIONS === "1"
});

function replayPendingProductEvents() {
  return getProductEventPublisher().replayBacklog();
}

async function recoverCoordinationAtStartup() {
  await channelMailbox.recoverInterruptedBatches();
  await sessionMailbox.importQueuedAutomations();
  await executionChecklistService.retireLegacyContinuations();
  await verificationBudgetService.recover();
  await coordinationRequestService.recover();
  await checklistContinuationService.recover();
  await coordinationDecisionService.recoverLegacy();
  let afterId = '';
  do {
    const page = await domainStore.readCoordinationStartupPage({ afterId, limit: 100 });
    for (const id of page.logicalSessionIds) await coordinationRequestService.migrateQueued(id);
    afterId = page.nextCursor;
  } while (afterId);
}

function startBackendRuntime() {
  console.log(`Corptie backend (${environmentName}) Store ready on http://127.0.0.1:${port}`);
  if (developmentPreview) {
    console.log("[development-preview] read-only browsing; recovery, providers, schedules and integrations disabled");
    return;
  }
  publishedContexts.start();
  if (shouldStartProvider("codex-app-server")) codexQuotaMonitor.start();
  runtimeFollowups.start();
  historyFollowups.start();
  trackStartupMaintenance(startKnowledgeEffects());
  trackStartupMaintenance(replayPendingProductEvents().catch(error => logError("product-event.replay", error)));
  trackStartupMaintenance(restoreTurnExecutionProbes().catch(error => logError("turn-probes.restore", error)));
  // Enabling a real provider is not consent to process imported history.
  if (!studioSource) trackStartupMaintenance(runStartupMaintenanceSeries({
    "memory-extraction.start": () => memoryExtractionScheduler.start(),
    "task-summary.start": () => taskSummaryService.start()
  }));
  worktreeAutoFollowService.start();
  startClientDeviceGateway({
    engineSettings, getSshWorkspaceServices,
    settingsReady: () => backendStoreReady && !dataLocation.migrationInProgress,
    foundationSettings: new FoundationSettingsService({ settings: foundationModelSettings, registry: agentProviderRegistry, sessions: sessionApplicationService,
      backgroundAgentService, taskSummaryService, memoryExtractionScheduler }),
    feishuGateway, mcpRegistryService, skillRegistryService, backgroundAgentService, assistantService, proxyChanged: () => codexRuntime.close(),
    modelCatalogScope, reserveSessionTitle,
    verificationBudgetService,executionChecklistService,sessionForkService,
    sessionAbilityPreferences,
    projectInitializationService,
    detailActionService, detailWritesAllowed: detailMigration.detailWritesAllowed,
    sessionPreparations: sessionBindingReadinessProbe.preparations,
    liveToolItems: id => providerEventIngestion.tools?.snapshot(id) ?? [],
    warmMessageSession: developmentPreview ? null : id => sessionBindingReadinessProbe.warmForOpen(id),
    store: domainStore, storeSettings, messageStore: domainStore, environmentName, developmentPreview, worktreeIntegrationJobService, repositoryApplicationService,
    emitEvent, readSessionTimelineWindow, getTimelineReadPool, requireAsyncSessionReference,
    sessionContextReferenceService, artifactService, scheduledSessionTaskService,
    turnObservability, agentProviderRegistry, switchSessionProvider, projectService,
    inspectWorkerSessionWorktree, reclaimWorkerSessionWorktree, sendUnifiedSessionMessage,
    readSessionWorktree: id => repositoryWorktreeStatusReader.worktreeDetail(id),
    setWorktreeAutoFollow: (id, input) => worktreeAutoFollowService.set(id, input),
    admitReliableMessage: sessionMessageOperation.admitReliableMessage,
    captureActiveMessageBinding: sessionMessageOperation.captureActiveMessageBinding,
    interruptUnifiedSession, holdLiveInterrupt, cancelQueuedUserMessage, setMessageQueuePaused, deleteUserMessage, withdrawUserMessage, respondUnifiedSessionApproval, respondUnifiedSessionUserInput,
    resolveSessionChannelRequest,
    publishStateChangesIfNeeded, projectDiscussionService, sessionApplicationService,
    projectSessionStartApplicationService, chatResourceService, launchAgentSession, decorateSessionForClient,
    readSessionUsage, getGatewayUsage, setWorkerSessionArchivedForEntityRoutes, restartWorkerSessionForEntityRoutes,
    taskDeletionService, clearProjectAvatarFile, createAndStartWorkerSession,
    getClientDeviceGateway: () => clientDeviceGateway,
    onError: workspaceHost ? error => {
      console.error("[workspace-host] failed to start", error.code ?? error.message);
      process.exitCode = 1;
      void shutdown();
    } : undefined,
    onReady: async gateway => {
      if (gateway) {
        gateway.maintenance = maintenance;
        if (workspaceHost && !developmentPreview) {
          gateway.desktopWorkspaceRecovery = desktopWorkspaceRecovery({
            store: domainStore, gitWorkspaces, sessionWorkspaceRecoveryStatus, switchSessionWorkspace,
            recoverableAgentWorkDir, ensureAgentWorkDir, emitEvent,
            supportsSwitch: id => Boolean(id && agentProviderRegistry.supports(id, AGENT_PROVIDER_CAPABILITIES.WORKSPACE_TRANSITION))
          });
        }
        gateway.interruptUpgradeApprovals = maintenance.guard(() => agentProviderRegistry.interruptApprovalTurns());
        gateway.inspectUpgradeBlockers = async (includeDetails = false, workloadPolicy) => {
          const forced = workloadPolicy === "interruptAll";
          const blockers = forced ? [] : await persistentRuntimeLifecycle.inspectBackendUpgradeBlockers(includeDetails);
          if (!backendStoreReady || dataRootMigrationCoordinator.isMaintaining() || !domainStore.writerIdle) {
            blockers.push({ kind: "store_busy", count: 1 });
          }
          if (forced) return blockers;
          const active = [...agentProviderRegistry.activeExecutions.values()].reduce((n, count) => n + count, 0);
          if (active) blockers.push({ kind: "provider_executions", count: active });
          return blockers;
        };
      }
      clientDeviceGateway = gateway;
      if (workspaceHost) {
        workspaceListener = await workspaceHost.start({ gateway, shutdown, port, firstRunSetup, dataRootMigrationCoordinator, health: () => ({
          storeReady: backendStoreReady, deviceGatewayReady: Boolean(clientDeviceGateway),
          maintenance: Boolean(domainStore.migrationInProgress || maintenance.active || dataRootMigrationCoordinator.isMaintaining())
        }) });
      }
      // Restore the locally authorized SSH jobs even if Settings stays closed.
      if (gateway?.resourceWritesAllowed && (process.platform === "darwin" ||
          (process.platform === "win32" && workspaceHost))) getSshWorkspaceServices();
    }
  });
  scheduleBackendStartupMaintenance({
    taskDeletionService, trackStartupMaintenance, runProviderStartupMaintenance,
    readMovedWorktrees: () => domainStore.prepareStartupSessionInventory(), worktreeIntegrationJobService, reconcileEntityWorkerSessionsAtStartup,
    reconcileProjectChatsAtStartup, artifactService, feishuGateway,
    skillRegistryService, legacySessionHistoryRepairService, childTaskDeliveryService, taskCoordinationService
  });
}

const {
  resumeSessionRecoveryAttemptsAtStartup, deleteHistoricalUnusableTaskSessionsAtStartup,
  recoverPendingWorkspaceTransitions
} = createStartupRecoveryOperations({
  store: domainStore, sessionApplicationService, sessionRecoveryCoordinator,
  sessionBindingRepository: {resolve:requireAsyncSessionReference}, sessionProviderSwitchCoordinator,
  workspaceTransitionRuntimeForLogicalSession
});
const { runProviderStartupMaintenance } = createProviderStartupMaintenance({
  resumeSessionPreparationsAtStartup: () => sessionBindingReadinessProbe.preparations.resumeAtStartup({
    onRestoredBinding(reference, preparedAt) {
      const capability = AGENT_PROVIDER_CAPABILITIES.TURN_HISTORY_RECONCILE;
      if (!agentProviderRegistry.supports(reference.providerId, capability)) return;
      trackStartupMaintenance(historyFollowups.run(async () => {
        const { items } = await agentProviderRegistry.invoke(reference.providerId, capability, reference);
        const before = performance.timeOrigin;
        const turnIds = new Set(items.filter(item => {
          const time = Date.parse(item.createdAt);
          return item.type === "userMessage" && time >= preparedAt && time < before;
        }).map(item => item.turnId));
        if (!turnIds.size) return;
        const { sessionId, bindingId, providerId, providerSessionId, routingVersion } = reference;
        await domainStore.importMissingProviderTurns({
          reference: { sessionId, bindingId, providerId, providerSessionId, routingVersion },
          items: items.filter(item => turnIds.has(item.turnId))
        });
      }).catch(error => logError("provider-turns.restore", error)));
    }
  }),
  projectSessionStartupCoordinator, projectToolsetInitializer,
  recoverSandboxTurns: () => projectSessionStartApplicationService.managedSandboxCoordinator.recoverPendingTurns(),
  environmentName, bundledAgentMemoryPath, collaborationMcpServerPath,
  codexRuntime, openClackyManager,
  setProviderRuntimeReadiness, shouldStartProvider,
  codexResetForecastMonitor,
  resumeSessionRecoveryAttemptsAtStartup, deleteHistoricalUnusableTaskSessionsAtStartup,
  recoverPendingWorkspaceTransitions: async () => {
    await recoverPendingWorkspaceTransitions();
    await projectInitializationService.serialize(() => projectInitializationService.git.recoverPending());
  },
  reconcileMovedWorkspaceRoutes, sessionRuntimeReleaseService
});

// Keep admission closed until recovery commits and the coordination consumer
// is installed. The transport/health loop remains live throughout.
let startupExecutionRecovered = developmentPreview;
if (!developmentPreview) {
  try {
    startupStage("executionRecovery");
    const reconciled = await reconcileStartupQueue(dataLocation, registerRuntimeQueuedWork, scheduleStateSyncPublish);
    startupStage("queueRecovered");
    startupStage("coordinationRecovery");
    await recoverCoordinationAtStartup();
    await startCoordinationEffects();
    scheduledSessionTaskService.start();
    projectSessionAutomation = new ProjectSessionAutomation({
      cleanup:taskDeletionService.quick, continuations:checklistContinuationService,
      review:(projects,signal,onBatch)=>taskSummaryService.reviewCleanup(projects,signal,onBatch)
    });
    taskDeletionService.quick.automation=projectSessionAutomation;
    projectSessionAutomation.start();
    runtimeActivity.startQueueTimer();
    startupExecutionRecovered = true;
    if (Object.values(reconciled).some(count => count > 0)) {
      console.warn(`[startup-interruption-reconcile] ${JSON.stringify(reconciled)}`);
    }
  } catch (error) {
    await Promise.allSettled([closeCoordinationEffects(), projectSessionAutomation?.stop(), scheduledSessionTaskService.stop(), runtimeActivity.stopTimers()]);
    console.error(`[startup-interruption-reconcile] readiness blocked code=${error?.code ?? "STARTUP_RECOVERY_FAILED"} error=${error?.message ?? error}`);
    emitEvent("BackendStartupRecoveryFailed", {
      code: error?.code ?? "STARTUP_RECOVERY_FAILED", error: error?.message ?? String(error)
    }, { recordSessionEvent: false });
  }
}
if (startupExecutionRecovered) {
  backendStoreReady = true;
  startupStage("storeReady");
  emitEvent("BackendStoreReady", { ready: true, time: now() }, { recordSessionEvent: false });
  startBackendRuntime();

  if (!developmentPreview) {
    if (!dataRootMigrationCoordinator.isMaintaining()) {
      trackStartupMaintenance(turnObservability.initialize().catch(error => logError("turn-observability.initialize", error)));
    }
    // Both Workers use the same WAL. Keep the resumable history pass last
    // since it may wait for foreground writers for an unbounded time.
    trackStartupMaintenance(runStartupMaintenanceSeries({
      "coordination.repair": () => repairCoordinationSummariesOffMainThread(dataLocation),
      "store.history-backfill": async () => {
        await backfillHistoryOffMainThread(dataLocation);
        console.info("[backend-startup]", JSON.stringify({
          stage: "historyBackfillComplete", elapsedMs: Math.round(performance.now() - startupBegin)
        }));
      }
    }));
  }
}



const shutdownBackend = createBackendShutdown({
  backgroundAgentService, memoryExtractionScheduler, memoryTopicService, chatResourceService, getClientDeviceGateway: () => clientDeviceGateway,
  taskSummaryService, turnObservability, runtimeActivity, mcpCleanupInterval, turnExecutionProbe, mcpRegistryService,
  stateSyncPublisher, scheduledSessionTaskService,
  getResetForecastMonitor: () => codexResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime, skillMcpGateway,
  runIsolationCoordinator, projectCodeFreshnessMonitor,
  closeProjectDatabaseWorkers: () => projectCodeProduction.closeDatabaseWorkers(),
  stopConsumers: () => closeCoordinationEffects(true),
  closeProviderIngress: async () => {
    await domainStore.conversationPersistence?.shutdown();
    await Promise.all([codexNotificationReceiver.close(), claudeNotificationReceiver.close(), openClackyManager.closeIngress()]);
    if (backendStoreReady && !developmentPreview) await runtimeFollowups.idle();
    await providerEventPublisher.close();
  },
  closeDomainEffects: async () => { publishedContexts.close(); await closeLiveWrites(); await domainStore.conversationPersistence?.close(); await closeKnowledgeEffects(); },
  closeTimelineReadPool: closeInteractiveReadPools, domainStore, dataRootMigrationCoordinator,
  backendDataRootOwnership
});

function shutdown() {
  workspaceListener?.close();
  maintenance.stopping();
  worktreeAutoFollowService?.stop();
  return Promise.allSettled([projectSessionAutomation?.stop(),codexQuotaMonitor.stop()]).finally(() => skillMcpGateway.close()).finally(() => codexAccounts.close()).finally(() => shutdownBackend());
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

function activateStoredBackendLogging() {
  const configuredDirectory = dataLocation.logDirectory();
  const options = { mirrorToOriginalConsole: environmentName === "development" };
  configureBackendLogging(configuredDirectory, options);
}

function normalizeEnvironment(value = "") {
  const normalized = String(value || "").toLowerCase();
  return normalized === "dev" || normalized === "development" ? "development" : "production";
}
