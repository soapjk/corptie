import { normalizeConversationMessage } from "./application/conversationMessage.mjs";
import { McpInteractionBroker } from "./application/mcpInteractionBroker.mjs";
import { computerUseBridgeFingerprint } from "./application/computerUseBridge.mjs";
import { builtinComputerUseConfig, computerUseEnginePreset, computerUseEngineFingerprint } from "./application/computerUseEngine.mjs";
import { isComputerUseMcpConfig, isNativeComputerUseMcpConfig, isComputerUseBridgeConfig, isBuiltinComputerUseConfig } from "./application/computerUseGatewayPolicy.mjs";
import { InitialMessageTitleService } from "./application/initialMessageTitleService.mjs";
import { logError } from "./utils/errorDiagnostics.mjs";
import { CodexAccountManager } from "./adapters/codexAccountManager.mjs";
import { ProviderRuntimeSettings } from "./application/providerRuntimeSettings.mjs";
import { createProviderCredentialAdapters, selectedCredentialEnvironment } from "./adapters/providerCredentialAdapters.mjs";
import { conversationWorktreeBlocker, WorkChatReadOnlyTurnService } from "./application/workChatReadOnlyTurnService.mjs";
import { ExecutionChecklistService } from "./application/executionChecklistService.mjs";
import { ExecutionChecklistContinuationService } from "./application/executionChecklistContinuationService.mjs";
import { CoordinationDecisionService } from "./application/coordinationDecisionService.mjs";
import { VerificationBudgetService } from "./application/verificationBudgetService.mjs";
import { recordManualChildStop } from "./application/manualChildStop.mjs";
import { createParentChildStop } from "./application/parentChildStop.mjs";
let verificationBudgetService = null;
import { SessionMailboxService } from "./application/sessionMailboxService.mjs";
import { TaskCoordinationService } from "./application/taskCoordinationService.mjs";
import { ShadowSessionService } from "./application/shadowSessionService.mjs";
import { repairDuplicateCoordinationSummaries } from "./application/coordinationSummaryRepair.mjs";
import { ChildTaskReclamationService } from "./application/childTaskReclamationService.mjs";
import { CoordinationRequestService } from "./application/coordinationRequestService.mjs";
import { CoordinationTurnService } from "./application/coordinationTurnService.mjs";
import { SessionChannelMailboxService } from "./collaboration/sessionChannelMailboxService.mjs";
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
import { createProductEventPublisher } from "./application/productEventPublisher.mjs";
import { createStartupRecoveryOperations } from "./application/startupRecoveryOperations.mjs";
import {
  createSessionToolBindingProjection, desiredToolDomainIds
} from "./application/sessionToolBindingProjection.mjs";
import { createSessionToolContextResolver } from "./application/sessionToolScope.mjs";
import { createCodexNotificationReceiver } from "./adapters/codexNotificationReceiver.mjs";
import { createClaudeNotificationReceiver } from "./adapters/claudeNotificationReceiver.mjs";
import { createRuntimeAgentWorkQueue } from "./runtime/runtimeAgentWorkQueue.mjs";
import { createClaudeReplyProbe, createOpenClackyReplyProbe } from "./agent-provider/providers/providerReplyProbe.mjs";
import { readFile, rm, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { CodexEnvironmentRegistry } from "./runtime/codexEnvironmentRegistry.mjs";
import { createCodexEnvironmentRuntime } from "./agent-provider/bootstrap/codexEnvironmentRuntime.mjs";
import { createCodexEnvironmentSetup } from "./adapters/codexEnvironmentSetup.mjs";
import { ensureFirstRunAssistantGreeting } from "./application/firstRunAssistantGreeting.mjs";
import { FirstRunSetupService } from "./application/firstRunSetupService.mjs";
import { resolveExternalCommand, externalCommandCandidates } from "./utils/externalCommand.mjs";
import { createMockSessionFixtures } from "./application/mockSessionFixtures.mjs";
import { createBackendShutdown } from "./application/backendShutdown.mjs";
import { createWorkspaceTransitionContextReader } from "./application/workspaceTransitionContextReader.mjs";
import { execFile } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { pathExists, assertDirectory } from "./utils/localPathAccess.mjs";
import { sendJson, readJson } from "./application/backendHttpIO.mjs";
import { proxyEnvForProfile } from "./adapters/providerProxyEnv.mjs";
import { safeTurnFileChanges, turnDiffFor, writeTurnPatch, prepareExternalDiff, launchDiffTool } from "./application/turnDiffReview.mjs";
import { promisify } from "node:util";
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
import {
  mapCodexThreadToLegacyTimelineItems
} from "./adapters/codexAppServer.mjs";
import { configureChoiceParserRuntime, parseChoiceStageWithConfiguredParser } from "./adapters/choiceParser.mjs";
import { createCodexChoiceProjection } from "./adapters/codexChoiceProjection.mjs";
import { createSessionApplicationComposition } from "./application/sessionApplicationComposition.mjs";
import { createSessionForkOperations } from "./application/sessionForkOperations.mjs";
import { createForkWorktree } from "./runtime/forkWorktree.mjs";
import { createSessionReadinessProjection } from "./application/sessionReadinessProjection.mjs";
import { createAutomaticSessionRecovery } from "./application/automaticSessionRecovery.mjs";
import { SessionBindingReadinessProbe } from "./application/sessionBindingReadinessProbe.mjs";
import { createSessionMessageOperation } from "./application/sessionMessageOperation.mjs";
import { SessionStateDiagnostics } from "./application/sessionStateDiagnostics.mjs";
import { ProjectApplicationService } from "./application/projectApplicationService.mjs";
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
import { createPlatformOperationComposition, createWorkInitializationComposition } from "./application/platformOperationComposition.mjs";
import { createTaskWorktreeOperations } from "./application/taskWorktreeOperations.mjs";
import { createProjectWorktreeOperations } from "./application/projectWorktreeOperations.mjs";
import { PlatformConfirmationService } from "./application/platformConfirmationService.mjs";
import { createSessionCollaborationComposition } from "./application/sessionCollaborationComposition.mjs";
import { SessionChannelService } from "./collaboration/sessionChannelService.mjs";
import { loadStartupSessionInventory } from "./application/startupSessionInventory.mjs";
import { createManagedProviderSessionProjection } from "./application/managedProviderSessionProjection.mjs";
import { createProjectWorktreeStatusReader } from "./application/projectWorktreeStatusReader.mjs";
import { WorktreeAutoFollowService, automaticWorktreeMutationActive } from "./application/worktreeAutoFollowService.mjs";
import { WorkChatContextService } from "./application/workChatContextService.mjs";
import { WorkDiscussionApplicationService } from "./application/workDiscussionApplicationService.mjs";
import { WorkChatOperationService } from "./application/workChatDynamicTools.mjs";
import { createSessionWorkspaceComposition } from "./application/sessionWorkspaceComposition.mjs";
import { createWorkspaceSessionToolAuthority } from "./application/workspaceSessionToolAuthority.mjs";
import { createProviderTerminalLifecycle } from "./application/providerTerminalLifecycle.mjs";
import { createProviderWorkspaceSwitches } from "./application/providerWorkspaceSwitchOperation.mjs";
import { resolveWorkspaceTransitionRuntime } from "./application/workspaceTransitionRuntimeRouting.mjs";
import { archiveStoredSession } from "./application/sessionArchiveOperation.mjs";
import { handleSessionOrganizationHttpRequest } from "./application/sessionOrganizationHttpApi.mjs";
import { createSessionUsageReader } from "./application/sessionUsageReader.mjs";
import { createTaskExecutionComposition } from "./application/taskExecutionComposition.mjs";
import { TaskWorkspaceService } from "./application/taskWorkspaceService.mjs";
import { createWorkSessionStartupComposition } from "./application/workSessionStartupComposition.mjs";
import {
  persistedProviderWorkspaceProof
} from "./agent-provider/providerWorkspaceBindingService.mjs";
import { WorkspaceContinuationCoordinator } from "./application/workspaceContinuationCoordinator.mjs";
import { ArtifactService } from "./application/artifactService.mjs";
import { ChatResourceService } from "./application/chatResourceService.mjs";
import { migrateStoreOffMainThread } from "./store/storeMigrationRunner.mjs";
import { createSessionTimelineReader } from "./application/sessionTimelineReader.mjs";
import { ContextReadService } from "./application/contextReadService.mjs";
import { createBenchmarkControlPlaneComposition } from "./application/benchmarkControlPlaneComposition.mjs";
import { handleBenchmarkHttpRequest } from "./benchmark/httpApi.mjs";
import { handleArtifactHttpRequest } from "./application/artifactHttpApi.mjs";
import { clientCapabilities } from "./application/clientCapabilities.mjs";
import { startClientDeviceGateway } from "./application/clientDeviceGatewayComposition.mjs";
import { reconcileStartupQueue, scheduleBackendStartupMaintenance } from "./application/backendStartupMaintenance.mjs";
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
import { createProviderStartupPreflights } from "./agent-provider/bootstrap/providerStartupPreflightComposition.mjs";
import { SessionBindingRepository } from "./agent-provider/sessionBindingRepository.mjs";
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
import { CollaborationCore } from "./collaboration/collaborationCore.mjs";
import { CollaborationDeliveryDispatcher } from "./collaboration/collaborationDeliveryDispatcher.mjs";
import { CollaborationDeliveryRouteResolver } from "./collaboration/collaborationDeliveryRouteResolver.mjs";
import { createSessionChannelDeliveryOperation } from "./application/sessionChannelDeliveryOperation.mjs";
import { createCollaborationDeliveryQueue } from "./collaboration/collaborationDeliveryQueue.mjs";
import { createCollaborationHttpRoutes } from "./application/collaborationHttpComposition.mjs";
import { WorkApplicationService } from "./application/workApplicationService.mjs";
import { createTaskAndSession } from "./application/taskCreationApplicationService.mjs";
import { TaskCompletionService } from "./application/taskCompletionService.mjs";
import { ChildTaskDeliveryService } from "./application/childTaskDeliveryService.mjs";
let childTaskDeliveryService = null;
let taskCoordinationService = null;
import { SessionRuntimeReleaseService } from "./application/sessionRuntimeReleaseService.mjs";
import { HubService, createOpenAiEmbedder } from "./application/hubService.mjs";
import { AgentContextService } from "./application/agentContextService.mjs";
import { MemoryOperationService } from "./application/memoryOperationService.mjs";
import { MemoryRecallService } from "./application/memoryRecallService.mjs";
import { MemoryLifecycleService } from "./application/memoryLifecycleService.mjs";
import { SkillRegistryService } from "./application/skillRegistryService.mjs";
import { CollaborationRouter } from "./application/collaborationRouter.mjs";
import { SceneApplicationService } from "./scenes/sceneApplicationService.mjs";
import { handleSceneHttpRequest } from "./scenes/sceneHttpApi.mjs";
import { MemoryExtractor } from "./application/memoryExtractor.mjs";
import { MemoryExtractionScheduler } from "./application/memoryExtractionScheduler.mjs";
import { createMemoryModelClassifier, createLegacyMemoryClassifier } from "./application/memoryModelClassifier.mjs";
import { MemoryTopicService, createMemoryTopicClassifier } from "./application/memoryTopicService.mjs";
import { AssistantService, createAssistantIntentResolver } from "./application/assistantService.mjs";
import { createEntityHttpRoutes } from "./application/entityHttpComposition.mjs";
import { handleSshWorkspaceHttpRequest } from "./application/sshWorkspaceHttpApi.mjs";
import { SshConnectionService } from "./application/sshConnectionService.mjs";
import { SshWorkspaceProbeService } from "./application/sshWorkspaceProbeService.mjs";
import { SshWorkspaceTransport } from "./runtime/sshWorkspaceTransport.mjs";
import { SessionContextReferenceService } from "./application/sessionContextReferenceService.mjs";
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
import { BackendDataRootOwnership } from "./runtime/backendDataRootOwnership.mjs";
import { ProviderEventIngestionService } from "./application/providerEventIngestionService.mjs";
import { ProviderTurnResponseWatchdog } from "./application/providerTurnResponseWatchdog.mjs";
import { createTurnExecutionProbe } from "./application/turnExecutionProbeComposition.mjs";
import { ProviderEventProjector } from "./application/providerEventProjector.mjs";
import { LegacySessionHistoryRepairService } from "./application/legacySessionHistoryRepairService.mjs";
import { createSessionRecoveryComposition } from "./agent-provider/bootstrap/sessionRecoveryComposition.mjs";
import { CorptieStore } from "./store/corptieStore.mjs";
import { resolveCodexCommand, controlledCodexCommand, codexExecutableCandidates } from "./utils/codexCommand.mjs";
import { ProviderExecutableDiscovery } from "./application/providerExecutableDiscovery.mjs";
import { resolvePlatformAdminSession } from "./utils/platformAssistantIdentity.mjs";
import { environmentForCommand } from "./utils/externalCommand.mjs";
import {
  sessionHasActiveRun,
  workspaceContinuationKeepsSessionActive
} from "./utils/sessionPresentation.mjs";
import { defaultWorkspacePath, sessionWorkspacePath } from "./utils/workspacePaths.mjs";
import { ensureCorptieCodexRuntime, resolveCorptieRuntimePaths } from "./runtime/corptieCodexRuntime.mjs";
import { createProviderStartupMaintenance } from "./agent-provider/bootstrap/providerStartupMaintenance.mjs";
import { ensureAgentWorkDir, recoverableAgentWorkDir } from "./runtime/agentWorkDir.mjs";
import { clearWorkAvatar as clearWorkAvatarFile } from "./runtime/agentAvatar.mjs";
import { ensureCorptieClaudeRuntime, resolveCorptieClaudeRuntimePaths } from "./runtime/corptieClaudeRuntime.mjs";
import { ensureCorptieOpenClackyRuntime, resolveCorptieOpenClackyRuntimePaths } from "./runtime/corptieOpenClackyRuntime.mjs";
import { OpenClackyServerRuntime, resolveOpenClackyCommand, resolveOpenClackyManagedPort } from "./runtime/openClackyServerRuntime.mjs";
import {
  codexPermissionsForSession,
  normalizeCodexApprovalPolicy,
  normalizeCodexSandbox
} from "./utils/codexPermissions.mjs";
import { normalizeNewSessionDefaults } from "./utils/newSessionDefaults.mjs";
import { configureBackendLogging } from "./utils/backendLogging.mjs";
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
import { handleSessionWorkspaceHttpRequest } from "./application/sessionWorkspaceHttpApi.mjs";
import { createProjectCodeProductionComposition } from "./application/projectCodeProductionComposition.mjs";
import { initializeBackendStoreReadiness } from "./application/backendStoreReadiness.mjs";
import { activateStartupSessions } from "./application/startupSessionActivation.mjs";
import { createProjectWorktreeGitOperations } from "./application/projectWorktreeGitOperations.mjs";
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
import { handleFoundationModelUpdateHttpRequest, handleChoiceParserTestHttpRequest } from "./application/modelSettingsHttpApi.mjs";
import { BackendRuntimeActivity } from "./application/backendRuntimeActivity.mjs";
import { CodeTaskObservabilityService } from "./observability/codeTaskObservability.mjs";
import { handleCodeTaskObservabilityHttpRequest } from "./observability/codeTaskObservabilityHttpApi.mjs";
import { OBSERVABILITY_DEPENDENCY_PINS } from "./observability/dependencyContractManifest.mjs";
import {
  resolveStableSessionIdForProviderDetail
} from "./application/providerSessionIdentity.mjs";
import { RunIsolationAuthorityResolver, RunIsolationExecutionCoordinator } from "./runIsolation/index.mjs";
import { handleSessionTimelineHttpRequest } from "./application/sessionTimelineHttpApi.mjs";
import { handleSessionInteractionHttpRequest } from "./application/sessionInteractionHttpApi.mjs";
import { handleSessionConfigurationHttpRequest } from "./application/sessionConfigurationHttpApi.mjs";
import { handleProviderModelsHttpRequest, handleProviderSetupHttpRequest } from "./application/providerSetupHttpApi.mjs";
import { handleProjectWorkspaceHttpRequest } from "./application/projectWorkspaceHttpApi.mjs";
import { handleSessionCollectionHttpRequest } from "./application/sessionCollectionHttpApi.mjs";
import { handleSessionMutationHttpRequest } from "./application/sessionMutationHttpApi.mjs";
import { deleteSessionWithOptionalMerge } from "./application/sessionDeletionOperation.mjs";
import { handleSessionRecoveryHttpRequest, handleSessionExecutionHttpRequest } from "./application/sessionExecutionHttpApi.mjs";
import { createControlPlaneProjection } from "./application/controlPlaneProjection.mjs";
import { createSessionTitleReservations } from "./application/sessionTitleReservations.mjs";
import { createSessionTaskCommands } from "./application/sessionTaskCommands.mjs";
import { createTaskSessionProjection } from "./application/taskSessionProjection.mjs";
import { createProviderEventPublisher } from "./application/providerEventPublisher.mjs";
import { createTimelineChangeDispatcher } from "./application/timelineChangeDispatcher.mjs";
import { createScheduledSessionBoundary } from "./application/scheduledSessionBoundary.mjs";
import { createProjectActionHandlers } from "./application/projectActionHandlers.mjs";
import { createSessionWorkspacePresentation, historicalDetailProjection } from "./application/sessionWorkspacePresentation.mjs";
import { createProjectToolsetStatusReader } from "./application/projectToolsetStatusReader.mjs";
import { createProviderSessionRouteBootstrap } from "./application/providerSessionRouteBootstrap.mjs";
import { createSessionProviderAttachments } from "./application/sessionProviderAttachments.mjs";
import {
  prepareCodexProviderSessionInput as prepareCodexLaunchInput,
  prepareClaudeProviderSessionInput as prepareClaudeLaunchInput,
  startPreparedWorkSession as startPreparedWorkSessionWithAuthority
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
import { createStateSyncPublisher } from "./application/stateSyncPublisher.mjs";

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
  ? new RunIsolationExecutionCoordinator({ dataRoot: runIsolationDataRoot })
  : null;
// Startup/Snapshot/Toolset production owners compose their authoritative ports
// here. Until that integration exists, executable Toolset actions fail closed.
let runIsolationAuthorityResolver = new RunIsolationAuthorityResolver();
// 会话快照只返回尾部窗口的完整消息，更早的历史通过补拉端点按需获取。
// 打开会话时前端只渲染尾部一屏，全量 text（千级消息约 1MB+）是切会话延迟的主因。
const execFileAsync = promisify(execFile);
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
  readRevision: () => store.stateRevision(),
  recordSessionDiagnostic: (...args) => sessionStateDiagnostics.record(...args),
  invalidateDevices: () => {
    clientDeviceGateway?.inspectorEvents.invalidate();
    detailServiceFor(store, detailMigration).invalidateStateChanges();
    clientDeviceGateway?.events.invalidate({ inventory: true, control: true });
    clientDeviceGateway?.events.publishState();
  }
});
const { stateSyncClients, writeStateSyncFrame, publishStateChangesIfNeeded, scheduleStateSyncPublish } = stateSyncPublisher;
let stateSyncService = null;
let sessionBindingReadinessProbe = null;
let backendStoreReady = false;
let clientDeviceGateway = null;
let detailActionService = null;
const sessionStateDiagnostics = new SessionStateDiagnostics();
let taskExecutionOrchestrator = null;
let sessionWorkspaceOperations = null;
let projectCodeApplicationService = null;
let projectCodeStartupReceipts = null;
let workSessionStartupCoordinator = null;
let workSessionStartApplicationService = null;
let sessionRecoveryCoordinator = null;
let projectToolsetProduction = null;
let projectToolsetInitializer = null;
const dshLivePublisher = createDshLivePublisher({
  lastSessionEventSequence: (sessionId) => store.lastSessionEventSequence(sessionId),
  broadcastDshMuxFrame, broadcastDshHostFrame
});
const { publishDshPromptStart, publishDshPromptFailure } = dshLivePublisher;
const runtimeActivity = new BackendRuntimeActivity({
  emitEvent,
  tickAgentWorkQueue: (...args) => tickAgentWorkQueue(...args),
  updateMockProgress
});
const reportedUnclassifiedProviderSessionIds = new Set();
const sessionCollaborationV2Enabled = process.env.CORPTIE_SESSION_COLLABORATION_V2 !== "0";
const store = new CorptieStore();
const domainStore = new AsyncCorptieStore();
const detailMigration = detailMigrationConfiguration({ developmentPreview,
  webCardIDs: parseDetailWebCards(process.env.CORPTIE_DETAIL_WEB_CARDS) });
const {
  sessionToolMetadata, resolveToolHostBinding,
  prospectiveToolHostBinding, prepareDesiredWorkspaceToolMaterialization
} = createSessionToolBindingProjection({
  store,
  prepareDesiredReplacement: (input) => toolHostMaterializationCoordinator.prepareDesiredReplacement(input)
});
let sshWorkspaceServices;
function getSshWorkspaceServices() {
  if (sshWorkspaceServices?.dataRoot !== store.dataRoot) {
    const connections = new SshConnectionService({ repository: store.sshWorkspaces, referenceDirectory: join(store.dataRoot, "ssh", "references") });
    const transport = new SshWorkspaceTransport({ resolveConnection: (id) => connections.resolve(id) });
    sshWorkspaceServices = { dataRoot: store.dataRoot, connections,
      probes: new SshWorkspaceProbeService({ repository: store.sshWorkspaces, transport }) };
  }
  return sshWorkspaceServices;
}
const turnObservability = new CodeTaskObservabilityService({
  store,
  environment: environmentName,
  dataRootResolver: () => store.settings().dataRoot,
  resolveArtifactPin: (artifactId, version) => {
    const stored = store.getArtifactVersion(artifactId, version);
    if (!stored) return null;
    const expected = OBSERVABILITY_DEPENDENCY_PINS.find((entry) => entry.artifactId === artifactId && entry.version === version);
    return expected ? { ...stored,
      acceptanceState: stored.approvalStatus === "approved" ? "approved_fixed" : "unapproved" } : null;
  }
});
const providerEventProjector = new ProviderEventProjector({ store });
let providerTurnResponseWatchdog = null;
let turnExecutionProbe = null;
const { scheduleTimelineChangePublish } = createTimelineChangeDispatcher({
  store,
  resolveSessionReference: (sessionId) => sessionBindingRepository?.resolve(sessionId),
  invalidateDevices: (change) => clientDeviceGateway?.events.invalidate(change),
  publishDeviceTimeline: (sessionId) => clientDeviceGateway?.events.publishTimeline(sessionId),
  publishQuickMessages: (change) => {
    clientDeviceGateway?.events.publishQuickMessages(change);
    emitEvent("SessionQuickMessagesChanged", change, { sessionId: change.sessionId, recordSessionEvent: false });
  },
  scheduleTimelineChange: (change) => runtimeActivity.scheduleTimelineChange(change)
});
const providerEventPublisher = createProviderEventPublisher({
  store, eventLog, sseClients, now, resolveProviderEventBinding,
  scheduleTimelineChangePublish, scheduleStateSyncPublish, scheduleAgentWorkDrain,
  onCommittedMessageDelivery: (envelope) => {
    taskSummaryService.onCommittedMessageDelivery(envelope);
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
const providerEventIngestion = new ProviderEventIngestionService({
  store,
  resolveBinding: resolveProviderEventBinding,
  project: (context) => providerEventProjector.project(context),
  onCommitted: publishProviderEventOutbox,
  observe: (context) => {
    observeSessionContextEvent(context);
    const observation = turnObservability.ingestProviderEvent(context);
    providerTurnResponseWatchdog?.observe(context);
    turnExecutionProbe?.observe(context);
    return observation;
  }
});
const workspaceRoutePreparationCache = new WorkspaceRoutePreparationCache({ ttlMs: 15_000 });
let codexResetForecastMonitor = null;
const { sessionWithLogicalWorkspace } = createSessionWorkspacePresentation({ store });
const codexChoiceProjection = createCodexChoiceProjection({
  store, developmentPreview, upsertManagedCodexSession, emitEvent, now
});
const { scheduleCodexChoiceParseForText, bumpChoiceGeneration } = codexChoiceProjection;
const sessionTitleReservations = createSessionTitleReservations({ store });
const { reserveSessionTitle } = sessionTitleReservations;
const collaborationCore = new CollaborationCore(store);
const {
  workspaceInventory, requireAgentLogicalSession,
  callWorkspaceDynamicTool
} = createWorkspaceSessionToolAuthority({
  store, collaborationCore,
  getSessionWorkspaceOperations: () => sessionWorkspaceOperations
});
const managedProviderSessionProjection = createManagedProviderSessionProjection({
  store, collaborationCore, sessionWithLogicalWorkspace,
  workspaceRoutePreparationCache,
  getStartupReceipt: (logicalSessionId) => projectCodeStartupReceipts?.require(logicalSessionId) ?? null,
  reportedUnclassifiedProviderSessionIds, now, emitEvent
});
const workService = new WorkApplicationService({
  store,
  onEntityChanged: (type, payload) => emitEvent(type, payload)
});
const workDiscussionService = new WorkDiscussionApplicationService({ workService, launch: (input) => launchWorkChatSession(input) });
let sessionRuntimeReleaseService = null;
const taskCompletionService = new TaskCompletionService({
  store,
  onCompleted: (task, operation) => {
    emitEvent("TaskChanged", {
      action: "user-intent-completion",
      entity: task,
      completionOperationId: operation.operationId
    });
    sessionRuntimeReleaseService?.releaseCompletedTaskSessions(task.id);
  }
});
const {
  reportTaskAcceptanceForAgent, getBoundTaskForAgent,
  captureTaskIntegrationForAgent,
  reviseTaskForSession, completeTaskForSession
} = createSessionTaskCommands({
  store, collaborationCore, workService, taskCompletionService,
  presentTaskForClient: (task) => presentTaskForClient(task)
});
const cleanupRepositoryArtifactCommitHook = path => cleanupArtifactCommitHook(path);
const artifactService = new ArtifactService({ store });
const assertRepositoryArtifactCommit = (path, args) => assertManagedArtifactGitOperation(path, args, {
  verifyPromotion: fixed => artifactService.verifyRepositoryPromotion(fixed)
});
const contextReadService = new ContextReadService({ store });
const chatResourceService = new ChatResourceService({ store, artifacts: artifactService });
const sceneService = new SceneApplicationService({ store });
let benchmarkControlPlane = null;
const dataRootMigrationCoordinator = new DataRootMigrationCoordinator({
  store,
  environment: environmentName,
  inspectBlockers: inspectDataRootMigrationBlockers,
  quiesce: quiescePersistentRuntime,
  resume: resumePersistentRuntime,
  migrateRoot: options => migrateDataRoot({
    ...options,
    beforeCommit: ({ stagingLayout }) => rebaseCodexStoragePaths({ ...options, stagingLayout })
  })
});
const workChatContextService = new WorkChatContextService({ store, artifactService });
let workChatOperationService = null;
let sessionCollaborationService = null;
const sessionChannelService = new SessionChannelService({ store, collaborationCore });
const channelMailbox = new SessionChannelMailboxService({
  store, sessionChannelService, enabled: process.env.CORPTIE_CHANNEL_BATCHING_ENABLED !== "0"
});

const sessionMailbox = new SessionMailboxService({ store, channelService: sessionChannelService, channelMailbox,
  moveQueuedWork: (...args) => moveRuntimeQueuedWork(...args),
  resolveActor: id => collaborationCore.getAgentForSession(id)?.agentId,
  wake: (sessionId, taskId) => {
    if (taskId) scheduleAgentWorkDrain(sessionId, null, taskId);
    else void tickAgentWorkQueue().catch(error => { logError("mailbox.tick", error, { stage: "tick" }); console.error(`[mailbox] ${error.code ?? error.message}`); });
  },
  changed: sessionId => emitEvent("SessionMailboxChanged", { sessionId, ...sessionMailbox.summary(sessionId) }, { sessionId }),
  validateExternal: (row, authorization) => {
    if (authorization.purpose === "verification_continuation") {
      const operation=store.getAgentTask(row.operation_id),id=operation?.source?.verificationContinuation?.instructionId;
      const budget=id&&verificationBudgetService.read(id);
      const session=operation&&store.getSession(operation.sessionId),task=session?.taskId&&store.getTask(session.taskId);
      if(!budget || !task || !verificationBudgetService.taskCanManage(task.id,budget) || !budget.resumeOperationIds.includes(operation.taskId))throw Object.assign(new Error("验证续作已失效"),{code:"VERIFICATION_RESUME_RETIRED"});
      const link=operation.source?.checklistContinuation;if(link)checklistContinuationService.validate(row,{...authorization,planId:link.planId,generation:link.generation});
      return;
    }
    if (authorization.purpose === "shadow_decision") return taskCoordinationService.shadow.validateDecision(row, authorization);
    if(authorization.purpose==='checklist_continuation')return checklistContinuationService.validate(row,authorization);
    if(authorization.purpose==='checklist_decision_answer')return coordinationDecisionService.validate(row,authorization);
    if (authorization.purpose === "shadow_request") return taskCoordinationService.shadow.validateRequest(row, authorization);
    if (authorization.purpose === "shadow_delivery_blocked") return taskCoordinationService.shadow.validateDeliveryEvent(row, authorization);
    if (authorization.checklistTaskId) {
      throw Object.assign(new Error("Legacy checklist continuation retired"), { code: "CHECKLIST_CONTINUATION_RETIRED" });
    }
    if (authorization.coordinationDispatchId || authorization.observedOperationId) {
      if (!taskCoordinationService) throw Object.assign(new Error("Coordination unavailable."), { code: "CAPABILITY_UNAVAILABLE" });
      return taskCoordinationService.validateMailbox(row, authorization);
    }
    if (row.source_type === "automation") {
      const task = store.getScheduledSessionTask(row.source_id);
      const work = row.operation_id ? store.getAgentTask(row.operation_id) : null;
      const run = work?.source?.scheduledRunId ? store.getScheduledSessionRun(work.source.scheduledRunId) : null;
      const ownerId = taskCoordinationService?.shadow?.automationOwner(task);
      const target = ownerId ? taskCoordinationService.shadow.resolveRecipient(ownerId) : null;
      const expectedRecipient = ownerId ? (target?.status === "ready" ? target.sessionId : null) : task?.logicalSessionId;
      if (!task || expectedRecipient !== row.recipient_session_id || task.status === "cancelled" || !run
          || ["cancelled", "failed", "skipped", "missed"].includes(run.status)) {
        throw Object.assign(new Error("MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED"), { code: "MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED" });
      }
      return authorizeScheduledSessionTask({ actor: { type: task.creatorType, id: task.creatorId },
        logicalSessionId: task.logicalSessionId, environment: environmentName });
    }
    if (authorization.ownerLogicalSessionId !== row.recipient_session_id || authorization.sourceId !== row.source_id) {
      throw Object.assign(new Error("MAILBOX_EVENT_SCOPE_REQUIRED"), { code: "MAILBOX_EVENT_SCOPE_REQUIRED" });
    }
  },
  workEvent: (type, work) => {
    scheduledSessionTaskService.handleAgentWorkEvent(type, work);
    taskCoordinationService?.onRuntimeEvent(type, { task: work });
    checklistContinuationService?.onRuntimeEvent(type,{task:work,sessionId:work.sessionId});
  }
});
channelMailbox.sessionMailbox = sessionMailbox;
let checklistContinuationService=null,coordinationDecisionService=null;
const executionChecklistService = new ExecutionChecklistService({ store,
  changed: value => {emitEvent("ExecutionChecklistChanged", { taskId: value.taskId, revision: value.revision, checklist: executionChecklistService.display(value, false) },
    { sessionId: store.getLogicalSession(value.logicalSessionId)?.legacySessionId });checklistContinuationService?.changed(value);}
});
verificationBudgetService = new VerificationBudgetService({ store, emitEvent,
  resumeQueued: operation => scheduleAgentWorkDrain(operation.sessionId),
  resume: ({operationId,session,sourceOperationId,instructionId}) => {const result=sessionMailbox.enqueueExternalOperation({ taskId:operationId,sessionId:session.id,agentId:session.agentId,kind:"user",priority:10,localVisibility:"status_only",text:"用户已增加验证预算并要求继续原指令。读取现有结果，从尚未完成的步骤继续；不要重跑已经完成的验证或Git操作。",source:{type:"mailbox_event",verificationContinuation:{instructionId,sourceOperationId}} },{sourceType:"system",authorization:{sourceId:operationId,purpose:"verification_continuation",ownerLogicalSessionId:store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId}});checklistContinuationService?.bindInstructionResume(instructionId,result.task);return result;},
  readOnly: developmentPreview,
  scope: context => executionChecklistService.scope(context),
  workingDirectory: sessionId => projectWorkingDirectoryForSession(sessionId),
  interrupt: sessionId => interruptUnifiedSession(sessionId, { type: "verification_budget" }, { reason: "verification_budget_exhausted" }),
  changed: budget => {
    const notice=verificationBudgetService.notice(budget);
    const ids=new Set([budget.sessionId,...(budget.instructionId?store.selectAll('SELECT DISTINCT executor_session_id FROM verification_budget_charges WHERE instruction_id=?',[budget.instructionId]).map(row=>row.executor_session_id):[])].filter(Boolean));
    for(const id of ids)emitEvent("VerificationBudgetChanged",{...budget,notice},{sessionId:store.getLogicalSession(id)?.legacySessionId ?? id,...(notice?{eventId:`${notice.id}:state:${id}`}:{})});
  }
});
sessionMailbox.verificationBudget = verificationBudgetService;
executionChecklistService.instructionRoot=id=>verificationBudgetService.operationRoot(store.selectOne('SELECT * FROM agent_operations WHERE task_id=?',[id]));
const {
  dispatchSessionChannelDelivery, inspectCollaborationSession,
  resumeCollaborationSession, startCollaborationTurn
} = createSessionChannelDeliveryOperation({
  store, sessionChannelService, now, channelMailbox,
  resumeSession: (sessionId, context) => sessionApplicationService.resumeSession(sessionId, context),
  sendMessage: sendUnifiedSessionMessage
});

const hubService = new HubService({
  store,
  embedder: createOpenAiEmbedder(store.choiceParserSettings())
});
const memoryRecallService = new MemoryRecallService({ store, hubService });
const memoryTopicService = new MemoryTopicService({ store });
const memoryLifecycleService = new MemoryLifecycleService({ store });
const agentContextService = new AgentContextService({ store, hubService, recallService: memoryRecallService });
const memoryOperationService = new MemoryOperationService({
  store,
  hubService,
  recallService: memoryRecallService,
  resolveAgentForSession: (sessionId) => collaborationCore.getAgentForSession(sessionId),
  onDiagnostic: (diagnostic) => console.warn("[memory-operation]", JSON.stringify(diagnostic))
});
const collaborationRouter = new CollaborationRouter({ store });
const memoryExtractor = new MemoryExtractor({ store,
  readWindow: input => store.getBackgroundReadPool().readMemoryMessageWindow(input),
  readCandidates: input => store.getBackgroundReadPool().readExtractionCandidates(input) });
const memoryExtractionScheduler = new MemoryExtractionScheduler({ store, extractor: memoryExtractor });
const pendingMemorySourceChanges = new Map();
store.setMemorySourcesChangedListener(rows => {
  const schedule = pendingMemorySourceChanges.size === 0;
  for (const { sessionId, itemId } of rows) {
    if (!pendingMemorySourceChanges.has(sessionId)) pendingMemorySourceChanges.set(sessionId, new Set());
    pendingMemorySourceChanges.get(sessionId).add(itemId);
  }
  if (schedule) queueMicrotask(() => {
    for (const [sessionId, ids] of pendingMemorySourceChanges) {
      emitEvent("MessageMemorySourcesChanged", { sessionId, itemIds: [...ids] }, { sessionId, recordSessionEvent: false });
    }
    pendingMemorySourceChanges.clear();
  });
});
const taskSessionProjection = createTaskSessionProjection({
  store, memoryScheduler: memoryExtractionScheduler, memoryTopicService,
  emitEvent, sessionWithLogicalWorkspace
});
const { settleEntityTaskFromSession, settleTaskForWorkspaceContinuation, reconcileEntityTasksAtStartup } = taskSessionProjection;
let settleMcpTurn = () => {};
const handleCommittedProviderTerminalLifecycle = createProviderTerminalLifecycle({
  store, emitEvent, sessionMailbox,
  recordWorkSettled: (task) => workspaceContinuationCoordinator.recordWorkSettled(task),
  settleEntityTaskFromSession, collaborationCore,
  continuePendingWorkspaceTransition: (...args) => continuePendingWorkspaceTransition(...args),
  continuePendingProviderSwitch: (...args) => continuePendingProviderSwitch(...args),
  resumeWorkAfterTransition, scheduleAgentWorkDrain,
  onTurnSettled: (entry) => settleMcpTurn(entry),checklistSettled:entry=>checklistContinuationService?.onTurnSettled(entry)
});
const assistantService = new AssistantService({
  store,
  workService,
  intentResolver: createAssistantIntentResolver(store.choiceParserSettings()),
  onEntityChanged: (type, payload) => emitEvent(type, payload)
});
const collaborationMcpServerPath = fileURLToPath(new URL("./mcp/collaborationMcpServer.mjs", import.meta.url));
const bundledAgentMemoryPath = fileURLToPath(new URL(
  environmentName === "development"
    ? "../resources/agent/global-instructions.development.md"
    : "../resources/agent/global-instructions.production.md",
  import.meta.url
));
const bundledCollaborationSkillPath = fileURLToPath(new URL("../resources/codex/skills/corptie-collaboration/SKILL.md", import.meta.url));
const bundledProjectToolsetReferencePath = fileURLToPath(new URL(
  "../resources/codex/skills/corptie-collaboration/references/project-tools-set.md",
  import.meta.url
));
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
  store, bundledAgentMemoryPath, corptieCodexRuntimePaths,
  corptieClaudeRuntimePaths
});
const {
  collaborationThreadOptionsWithAgentContext, collaborationProviderRuntimeOptionsWithAgentContext,
  claudeCollaborationRuntimeOptionsWithAgentContext, collaborationAgentContextInstructions
} = createCollaborationProviderOptions({
  agentContextService, corptieClaudeRuntimePaths, collaborationMcpServerPath, port, environmentName
});
const corptieOpenClackyRuntimePaths = resolveCorptieOpenClackyRuntimePaths({ environmentName });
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
  store,
  packageRoot: join(store.dataRoot, "skill-packages"),
  skillsDirs: {}
});
const mcpRegistryService = new McpRegistryService({ store, ephemeral: developmentPreview });
// Reconcile exact, durably queued package/Keychain cleanup after a prior crash.
void mcpRegistryService.initializeCredentials().then(() => mcpRegistryService.drainCleanup()).catch(() => {});
const mcpCleanupInterval = setInterval(() => {
  void mcpRegistryService.initializeCredentials().then(() => mcpRegistryService.drainCleanup()).catch(() => {});
}, 5 * 60 * 1000);
mcpCleanupInterval.unref();
function mcpAssignmentRevisionForAgent(agentId) {
  const skill = skillRegistryService.mcpAssignmentRevisionForAgent(agentId);
  const standalone = mcpRegistryService.installationRevision();
  return skill === "none" && standalone === "none" ? "none" : `${skill}:${standalone}`;
}
const sessionAbilityPreferences = new AsyncSessionAbilityPreferences({ store: domainStore });
skillRegistryService.sessionAbilityPreferences = sessionAbilityPreferences;
const mcpInteractions = new McpInteractionBroker({ store, emitEvent });
const computerUsePreset = async () => {
  const selected = await computerUseEnginePreset({ dataDir: store.dataDir });
  return { ...selected, config: selected.config ? builtinComputerUseConfig(store.dataDir) : null };
};

const skillMcpGateway = new SkillMcpGateway({
  connectComputerUseServer: (config, context, onElicitation) => agentProviderRegistry.invoke(
    context.providerId, AGENT_PROVIDER_CAPABILITIES.COMPUTER_USE_RUNTIME, config, { onElicitation }),
  onElicitation: (input) => mcpInteractions.request(input),
  computerUseSupport: (input) => agentProviderRegistry.get(input.providerId ?? input.metadata?.providerId)
    .descriptor.metadata.computerUse?.supported === true,
  executionContext: (input) => {
    const metadata = input.context.revalidate().metadata;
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
    const servers = {
      ...await skillRegistryService.mcpServersForAgent(actorId, providerId, { isolateFailures: true, sessionReference: reference }),
      ...await mcpRegistryService.serversForSession(reference, sessionAbilityPreferences)
    };
    // Official JS hosts retain state: isolate their home by the actual Session binding.
    for (const config of Object.values(servers)) {
      if (!isComputerUseMcpConfig(config)) continue;
      if (isComputerUseBridgeConfig(config)) config.observationRevision = await computerUseBridgeFingerprint(config);
      if (isBuiltinComputerUseConfig(config)) config.observationRevision = await computerUseEngineFingerprint(config);
      const identity = createHash("sha256").update(`${reference}:${context.providerBindingId ?? context.bindingId}`).digest("hex");
      const home = join(store.dataDir, "computer-use", "sessions", identity);
      await mkdir(home, { recursive: true });
      config.env = isNativeComputerUseMcpConfig(config) ? { ...config.env, CODEX_HOME: home } : config.env;
      config.cwd = home;
      config.isolatedEnv = true;
    }
    const enabled = new Set((await sessionAbilityPreferences.preferences(reference)).enabledMcpServerIds);
    return Object.fromEntries(Object.entries(servers).filter(([, config]) => !config.serverId || enabled.has(config.serverId)));
  },
  assertSessionEnabled: (input, target) => sessionAbilityPreferences.assertTargetEnabled(
    input.metadata?.logicalSessionId ?? input.metadata?.sessionId, target),
  assertSessionRequest: input => sessionAbilityPreferences.assertRequestEnabled(
    input.metadata?.logicalSessionId ?? input.metadata?.sessionId, input.tool),
  resolveRevision: mcpAssignmentRevisionForAgent
});
settleMcpTurn = ({ event, logicalRoute, session }) => {
  const logicalId = logicalRoute?.logicalSessionId ?? store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId;
  if (!logicalId) return;
  mcpInteractions.cancelSession(logicalId, event.turnId);
  void skillMcpGateway.endTurn(logicalId, event.turnId, event.type === "turn.cancelled" ? "Interrupt" : "Stop")
    .catch(error => logError("mcp.turn-ended", error));
};
const mcpSessionAvailabilityService = new McpSessionAvailabilityService({
  store, gateway: skillMcpGateway, registry: mcpRegistryService, preferences: sessionAbilityPreferences
});
// 把「Agent 启用的 Skill 解析」注入 AgentContextService，使 Agent 初始化上下文包含 Skill 信息。
agentContextService.resolveAgentSkills = (agentId, scope) => {
  return skillRegistryService.skillsForAgent(agentId, scope?.logicalSessionId ?? scope?.sessionId);
};
const collaborationDeliveryRouteResolver = new CollaborationDeliveryRouteResolver({
  core: collaborationCore,
  ensureRecipientSession: (task, options) => sessionCollaborationService.ensureTaskRecipientSession(task, options)
});
const collaborationDispatcher = new CollaborationDeliveryDispatcher({
  core: collaborationCore,
  runtime: {
    inspect: inspectCollaborationSession,
    resume: resumeCollaborationSession,
    startTurn: startCollaborationTurn
  },
  routeResolver: collaborationDeliveryRouteResolver,
  onEvent: (type, payload) => {
    const routed = payload?.sessionId
      ? (store.getLogicalSession(payload.sessionId)
        ?? store.getLogicalSessionByLegacySessionId(payload.sessionId))
      : null;
    emitEvent(type, payload, {
      sessionId: routed?.legacySessionId ?? (store.getSession(payload?.sessionId) ? payload.sessionId : null),
      source: { type: "collaboration", taskId: payload?.taskId ?? null, deliveryId: payload?.deliveryId ?? null }
    });
  }
});
const resolveScheduledSessionRoute = createScheduledSessionRouteResolver({ store, collaborationCore });
const {
  authorizeScheduledSessionTask, enqueueScheduledSessionWork,
  scheduledSessionHttpActor, scheduledSessionHttpLogicalSessionId
} = createScheduledSessionBoundary({
  store, environmentName, collaborationCore, emitEvent, scheduleAgentWorkDrain, sessionMailbox,
  canDeliverScheduledMessage: (deviceId) => clientDeviceGateway?.authority.canDeliverScheduledMessage(deviceId),
  registerRuntimeQueuedWork: (...args) => registerRuntimeQueuedWork(...args),
  runtimeQueuePosition: (...args) => runtimeQueuePosition(...args)
});
const scheduledSessionTaskService = new ScheduledSessionTaskService({
  store,
  environment: environmentName,
  observeListPerformance: (measurement) => {
    console.info(`[scheduled-task-performance] ${JSON.stringify({ stage: "service", ...measurement })}`);
  },
  authorize: authorizeScheduledSessionTask,
  resolveRoute: resolveScheduledSessionRoute,
  resolveActorLogicalSessionId: (actor) => actor?.type === "agent"
    ? requireAgentLogicalSession(actor.id).logical.logicalSessionId
    : null,
  enqueue: enqueueScheduledSessionWork,
  activate: async (payload) => {
    emitEvent("AutomationSessionActivationRequested", payload, { sessionId: payload.sessionId });
    const owner = sessionMailbox.logical(payload.sessionId);
    sessionMailbox.receiveEvent({ recipientSessionId: owner.logicalSessionId, sourceType: "system",
      sourceId: payload.taskId ?? payload.runId, body: "自动化请求激活此会话。", intent: "notification",
      idempotencyKey: `${payload.runId}:activation`,
      authorization: { ownerLogicalSessionId: owner.logicalSessionId, sourceId: payload.taskId ?? payload.runId } });
    return { delivered: true };
  },
  notify: async (payload) => {
    emitEvent("AutomationLocalNotificationRequested", payload, { sessionId: payload.sessionId });
    const owner = sessionMailbox.logical(payload.sessionId);
    sessionMailbox.receiveEvent({ recipientSessionId: owner.logicalSessionId, sourceType: "system",
      sourceId: payload.taskId ?? payload.runId, body: payload.body ?? payload.message ?? payload.title ?? "自动化通知。", intent: "notification",
      idempotencyKey: `${payload.runId}:notification`,
      authorization: { ownerLogicalSessionId: owner.logicalSessionId, sourceId: payload.taskId ?? payload.runId } });
    return { delivered: true };
  },
  onEvent: (type, payload) => emitEvent(type, payload, {
    sessionId: payload.task?.logicalSessionId
      ? store.getLogicalSession(payload.task.logicalSessionId)?.legacySessionId ?? null
      : null,
    source: { type: "scheduled_session_task", taskId: payload.task?.taskId ?? null }
  })
});
let platformOperationService = null;
let toolMaterializationPort = null;
const platformConfirmationService = new PlatformConfirmationService({ store });
const hostToolCatalog = createHostToolCatalog({
  executionChecklistService, verificationBudgetService,
  mcpRegistryService, onIntegrationChanged: (type, payload) => emitEvent(type, payload),
  memoryOperationService, artifactService, callWorkspaceDynamicTool,
  getProjectCodeApplicationService: () => projectCodeApplicationService,
  sessionCollaborationV2Enabled, port, skillRegistryService,
  scheduledSessionTaskService, getBoundTaskForAgent,
  reportTaskAcceptanceForAgent, completeTaskForSession, captureTaskIntegrationForAgent,
  reviseTaskForSession, sceneService,
  getToolMaterializationPort: () => toolMaterializationPort,
  getPlatformOperationService: () => platformOperationService,
  getSessionMailboxService: () => sessionMailbox,
  getWorkChatOperationService: () => workChatOperationService,
  contextReadService
});
let toolHostService = null;
const codexAppServerCommand = () => firstRunSetup.command("codex-app-server", resolveCodexCommand);
const codexEnvironmentRegistry = new CodexEnvironmentRegistry({
  path: () => join(store.dataRoot, "codex-environments.json"),
  isolatedHome: corptieCodexRuntimePaths.codexHome,
  hasExistingSessions: () => store.listSessions().some(session => session.external?.provider === "codex-app-server")
});
const codexRuntimeOptions = { environmentName, corptieHome: store.dataRoot, bundledMemoryPath: bundledAgentMemoryPath,
  bundledSkillPath: bundledCollaborationSkillPath, bundledProjectToolsReferencePath: bundledProjectToolsetReferencePath,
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
  ...proxyEnvForProfile(store.settings().agentProxy?.codex), CODEX_HOME: profile.home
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
function codexEnvironmentHasActiveSession(profile) {
  return store.listSessions({ archived: false }).some((session) =>
    session.external?.provider === "codex-app-server"
    && (session.external?.activeTurnId || session.activeTurnId || session.rawStatus?.activeTurnId)
    && codexEnvironmentRegistry.forThread(session.external?.threadId ?? session.id).profileId === profile.profileId);
}
const { loadCodexModels, loadClaudeModels, invalidateProviderModels } = createProviderModelCatalogLoaders({
  store, codexAppServerCommand, corptieCodexRuntimePaths, environmentForCommand,
  codexHome: () => codexEnvironmentRegistry.current.home,
  execFileAsync, readCodexDefaultConfig: () => readCodexDefaultConfig(codexEnvironmentRegistry.current.home), defaultWorkspacePath,
  claudeCommand: () => firstRunSetup.command("claude-sdk", () => resolveExternalCommand("claude")),
  claudeConnection: () => providerRuntimeSettings?.connectionMetadata("claude-sdk"),
  claudeEnvironment: () => providerRuntimeSettings?.executionEnvironment("claude-sdk",
    selectedCredentialEnvironment(process.env, "claude-sdk", providerRuntimeSettings?.sources["claude-sdk"])) ?? process.env
});
const { ensureCodexSessionPermissions, resolvedNewCodexRuntimeConfig } = createCodexSessionConfiguration({
  store, upsertManagedCodexSession, loadCodexModels,
  readDefaultConfig: () => readCodexDefaultConfig(codexEnvironmentRegistry.current.home)
});
const codexRuntime = createCodexEnvironmentRuntime({
  registry: codexEnvironmentRegistry, environment: codexEnvironment,
  assertProfileReady: (profile) => codexAccounts.assertProfileReady(profile),
  accountAuthentication: (profile, refresh, storageProfile) => codexAccounts.executionAuthentication(profile, refresh, storageProfile),
  prepare: prepareCodexEnvironment, instructions: codexEnvironmentInstructions,
  canRelease: (profile) => !codexEnvironmentHasActiveSession(profile),
  resolveSourceThread: (input) => {
    const logicalSessionId = input.dynamicToolMetadata?.logicalSessionId;
    const logical = logicalSessionId ? store.getLogicalSession(logicalSessionId) : null;
    return logical?.activeBinding?.providerId === "codex-app-server" ? logical.activeThreadId : null;
  },
  command: codexAppServerCommand,
  onNotification: (message, profile) => {
    if (message.method === "account/updated" && profile?.profileId === codexEnvironmentRegistry.current.profileId
      && codexRuntime.runningPrograms().some(program => program.profileId === profile.profileId && program.initialized)) {
      void firstRunSetup.invalidateConnectionTest("codex-app-server").catch(() => {});
    }
    handleCodexAppServerNotificationSafely(message);
  },
  onDynamicToolCall: (params) => toolHostService.execute({
    ...params,
    actorId: params.agentId,
    evidence: { kind: "provider-thread", providerId: "codex-app-server", threadId: params.threadId }
  })
});
const codexEnvironmentSetup = createCodexEnvironmentSetup({
  registry: codexEnvironmentRegistry, environment: codexEnvironment,
  prepare: prepareCodexEnvironment, runtimeOptions: codexRuntimeOptions,
  prepareSelection: async (profile) => {
    codexRuntime.assertProfileCapacity(profile);
    await codexRuntime.refreshAuthentication(profile);
  },
  afterAuthentication: (profile) => codexRuntime.refreshAuthentication(profile),
  // Legacy helper subprocesses inherit the selected default; ordinary Session
  // execution and recovery always use the explicit per-thread profile port.
  onEnvironmentChanged: (profile) => { process.env.CODEX_HOME = profile.home; },
  canImport: (profile) => codexRuntime.canRefreshAuthentication(profile)
    && !codexEnvironmentHasActiveSession(profile)
});
const workspaceContinuationCoordinator = new WorkspaceContinuationCoordinator({
  store,
  resolveAgent: (sessionId) => collaborationCore.getAgentForSession(sessionId)
    ?? ensureCollaborationAgentForSession(
      store.getSession(sessionId)
    ),
  enqueueWork: (task) => {
    const queued = store.enqueueAgentTask(task);
    registerRuntimeQueuedWork(queued.sessionId, queued.taskId);
    return queued;
  },
  scheduleDrain: (sessionId) => scheduleAgentWorkDrain(sessionId),
  onEvent: (type, payload) => {
    const sessionId = payload.logicalSession?.legacySessionId ?? payload.task?.sessionId ?? null;
    emitEvent(type, payload, {
      sessionId,
      source: { type: "workspace-continuation" }
    });
    const transitionId = payload.transitionId ?? payload.transition?.transitionId ?? null;
    if (transitionId) settleTaskForWorkspaceContinuation(transitionId);
  }
});
const workspaceTransitionManager = new ForkingWorkspaceTransitionManager({
  store,
  providerPort: codexRuntime,
  sourceTimelineItems: storedTransitionTimelineItems,
  requiredInstructionSources: ({ cwd }) => requiredWorkspaceInstructionSources(cwd),
  globalInstructionSources: () => knownGlobalInstructionSources(),
  confirmToolSchema: ({ threadId, dynamicTools }) => (
    codexRuntime.confirmThreadToolPlan(threadId, dynamicTools)
  ),
  prepareToolMaterialization: async ({
    logicalSessionId,
    sessionId,
    sourceBinding,
    binding,
    dynamicToolConfirmation
  }) => {
    const session = sessionId ? store.getSession(sessionId) : null;
    const source = sourceBinding?.bindingId
      ? store.getSessionToolCatalogMaterialization(logicalSessionId, sourceBinding.bindingId)
      : null;
    return toolHostMaterializationCoordinator.prepareAppliedReplacement({
      binding: prospectiveToolHostBinding({ logicalSessionId, binding, session }),
      desiredDomains: desiredToolDomainIds(source),
      providerConfirmation: dynamicToolConfirmation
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
  settings: () => store.settings(),
  adapters: {
    "codex-app-server": codexLifecycleAdapter({
      runtime: codexRuntime,
      ensureSessionPermissions: ensureCodexSessionPermissions,
      withPersistedToolConfirmation: withPersistedCodexToolConfirmation,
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
  store,
  connectionOptions: () => providerRuntimeSettings.executionOptions("claude-sdk"),
  environment: () => providerRuntimeSettings.executionEnvironment("claude-sdk", selectedCredentialEnvironment(process.env, "claude-sdk", providerRuntimeSettings.sources["claude-sdk"])),
  prepareSessionInput: prepareClaudeProviderSessionInput,
  onProviderEvent: handleClaudeProviderEventSafely,
  listModels: loadClaudeModels,
  onTurnSettled: handleClaudeTurnSettledSafely,
  prepareWorkspaceTransition: switchClaudeProviderWorkspace,
  bindWorkspace: (input) => persistedProviderWorkspaceProof(store, input),
  inspectWorkspaceBinding: (input) => persistedProviderWorkspaceProof(store, input),
  attachTools: async (attachment) => claudeToolHostAttachment(
    attachment,
    withWorkChatClaudeContext(
      await claudeCollaborationRuntimeOptionsWithAgentContext(attachment.actorId, attachment.metadata),
      attachment.metadata
    )
  ),
  executable: () => firstRunSetup.command("claude-sdk", () => resolveExternalCommand("claude", { environmentVariables: ["CORPTIE_CLAUDE_PATH"] })),
  resolveRuntimeOptions: (providerSessionId) => claudeRuntimeOptionsForSession(providerSessionId)
});
const openClackyManager = createOpenClackyRuntimeManager({
  configuredOpenClackyBaseURL, managedOpenClackyRuntime,
  corptieOpenClackyRuntimePaths, store,
  executeToolCall: (input) => toolHostService.execute(input),
  collaborationAgentContextInstructions, sessionStateDiagnostics,
  providerEventIngestion, handleCommittedProviderTerminalLifecycle, now
});
const openClackyWorkspaceTransitionManager = new ForkingWorkspaceTransitionManager({
  store,
  providerPort: new OpenClackyWorkspaceTransitionPort({
    store,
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
  requiredInstructionSources: ({ cwd }) => requiredWorkspaceInstructionSources(cwd),
  globalInstructionSources: () => knownGlobalInstructionSources(),
  prepareToolMaterialization: prepareDesiredWorkspaceToolMaterialization,
  onRouteCommitted: async (event) => {
    const logical = store.getLogicalSession(event.logicalSessionId);
    const sessionId = logical?.legacySessionId;
    if (!sessionId) return;
    const previous = store.getSession(sessionId);
    if (previous) {
      emitEvent("SessionWorkspaceSwitched", {
        session: sessionWithLogicalWorkspace(previous, logical),
        ...event
      }, { sessionId });
    }
    enqueueWorkspaceContinuationSafely(event.transitionId);
  }
});
const claudeWorkspaceTransitionManager = new ForkingWorkspaceTransitionManager({
  store,
  providerPort: new ClaudeWorkspaceTransitionPort({
    store,
    manager: claudeProviderRuntime.manager,
    instructionSources: requiredWorkspaceInstructionSources
  }),
  sourceTimelineItems: storedTransitionTimelineItems,
  requiredInstructionSources: ({ cwd }) => requiredWorkspaceInstructionSources(cwd),
  globalInstructionSources: () => knownGlobalInstructionSources(),
  prepareToolMaterialization: prepareDesiredWorkspaceToolMaterialization,
  onRouteCommitted: async (event) => {
    await commitManagedClaudeWorkspaceRoute(event);
    enqueueWorkspaceContinuationSafely(event.transitionId);
  }
});
const providerWorkspaceSwitches = createProviderWorkspaceSwitches({
  store, ensureLogicalRouteForCodexSession, sessionTransitionCheckpoint,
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
  store, codexRuntime, now, codexAppServerSessionCapabilities, upsertManagedCodexSession,
  withPersistedCodexToolConfirmation, collaborationThreadOptionsForSession,
  invalidateWorkspaceRoute: (logicalSessionId) => workspaceRoutePreparationCache.invalidate(logicalSessionId)
});
const { sendCodexProviderMessage } = createCodexTurnDispatcher({
  store, codexRuntime, resolvePreparedWorkspaceRoute, bumpChoiceGeneration,
  ensureCodexSessionPermissions, sessionWithLogicalWorkspace, collaborationThreadOptionsForSession
});
const { clearCodexAppServerSession } = createCodexConversationClear({
  store, codexRuntime, collaborationCore, ensureCodexSessionPermissions,
  reserveSessionTitle, collaborationThreadOptionsForSession, codexAppServerSessionCapabilities,
  ensureLogicalRouteForCodexSession, sessionWithLogicalWorkspace, upsertManagedCodexSession, emitEvent
});
const gitWorkspaces = new GitWorkspaceManager({
  store,
  onDirectCommitReleased: (repositoryId, reviewedWorktreeId) =>
    setImmediate(() => childTaskDeliveryService?.onRepositoryCommitReleased(repositoryId, reviewedWorktreeId)),
  transitions: workspaceTransitionManager,
  ensureCommitGate: assertRepositoryArtifactCommit,
  taskWorktreesRoot: ({ repositoryId }) => resolve(
    store.layout.worktreesDirectory,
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
const agentProviderRegistry = createProviderRuntimeRegistryComposition({
  codexCommand: codexAppServerCommand,
  store, claudeProviderRuntime, codexRuntime, openClackyManager,
  openClackyToolHostAttachment, applyOpenClackyToolPlanAtTurnBoundary,
  switchOpenClackyProviderWorkspace, prepareCodexProviderSessionInput,
  createCodexProviderSession,
  forkCodexSession: (input, context) => codexSessionCreator.create(input, context.forkSource),
  resumeCodexProviderSession, probeCodexProviderBinding,
  prepareCodexProviderExecution, stabilizeCodexRecoverySession,
  deleteCodexProviderSession, restartCodexProviderSession,
  renameCodexProviderSession, loadCodexModels, sendCodexProviderMessage,
  clearCodexAppServerSession, interruptCodexProviderSession,
  respondCodexProviderApproval, respondCodexProviderUserInput,
  manageCodexTurnChanges, updateCodexProviderConfiguration,
  updateCodexProviderPermissions, readCodexProviderAccountUsage,
  readCodexProviderSessionUsage, switchCodexProviderWorkspace,
  codexToolHostAttachment, withWorkChatCodexContext,
  collaborationProviderRuntimeOptionsWithAgentContext
});
// Composition root: provider-specific executable ports are confined here.
const { handleCodexAppServerNotificationSafely } = createCodexNotificationReceiver({
  store, codexRuntime, sessionStateDiagnostics, requireSessionReference,
  chatResourceService, agentProviderRegistry, providerEventIngestion, now,
  scheduleCodexChoiceParseForText, handleCommittedProviderTerminalLifecycle
});

const claudeNotificationReceiver = createClaudeNotificationReceiver({
  store, emitEvent, sessionWithLogicalWorkspace, providerEventIngestion,
  sessionStateDiagnostics, now, workspaceContinuationCoordinator,
  settleEntityTaskFromSession, collaborationCore, resumeWorkAfterTransition,
  scheduleAgentWorkDrain,
  continuePendingWorkspaceTransition: (...args) => continuePendingWorkspaceTransition(...args),
  continuePendingProviderSwitch: (...args) => continuePendingProviderSwitch(...args)
});

providerRuntimeSettings = new ProviderRuntimeSettings({
  path: () => join(store.layout.stateDirectory, "provider-credential-sources.json"),
  adapters: createProviderCredentialAdapters({ codexPaths: corptieCodexRuntimePaths,
    claudePaths: corptieClaudeRuntimePaths, openClackyPaths: corptieOpenClackyRuntimePaths,
    nativeCodexHome: codexEnvironmentRegistry.nativeHome }),
  isBusy: (providerId) => (agentProviderRegistry.activeExecutions.get(providerId) ?? 0) > 0
    || store.listSessions().some(session => session.external?.provider === providerId
      && (session.external?.activeTurnId || session.activeTurnId || session.rawStatus?.activeTurnId)),
  onChanged: (providerId) => {
    invalidateProviderModels(providerId);
    return firstRunSetup.invalidateConnectionTest(providerId);
  }
});
const codexCredentialReader = providerRuntimeSettings.adapters["codex-app-server"];
const codexAccounts = new CodexAccountManager({
  path: () => join(store.layout.stateDirectory, "codex-accounts.json"),
  registry: codexEnvironmentRegistry,
  readSource: (source) => codexCredentialReader.read(source),
  sourceKinds: codexCredentialReader.sourceKinds,
  candidates: codexCredentialReader.candidates,
  prepare: prepareCodexEnvironment,
  environment: codexEnvironment,
  command: codexAppServerCommand,
  isBusy: (profile) => !codexRuntime.canUpdateExecutionAccount(profile) || codexEnvironmentHasActiveSession(profile),
  bindingCount: (profile) => {
    const threads = new Set(Object.keys(codexEnvironmentRegistry.state.threads));
    if (profile.profileId === codexEnvironmentRegistry.legacy.profileId) {
      for (const archived of [false, true]) {
        for (const session of store.listSessions({ archived })) {
          if (session.external?.provider === "codex-app-server" && session.external.threadId) threads.add(session.external.threadId);
        }
      }
    }
    return [...threads].filter(id => codexEnvironmentRegistry.forThread(id).profileId === profile.profileId).length;
  },
  recycle: (profile) => codexRuntime.recycleExecutionAccount(profile),
  onSelected: async (profile) => {
    process.env.CODEX_HOME = profile.home;
    await firstRunSetup.invalidateConnectionTest("codex-app-server");
    sessionBindingReadinessProbe.invalidateProvider("codex-app-server");
    for (const archived of [false, true]) {
      for (const session of store.listSessions({ archived })) {
        if (session.external?.provider === "codex-app-server") store.touchSessionProjectionDependency(session.id);
      }
    }
  }
});
agentProviderRegistry.executionPolicy = {
  isEnabled: (providerId) => firstRunSetup.isEnabled(providerId),
  assertAllowed: (providerId) => firstRunSetup.assertExecutionAllowed(providerId),
  prepare: (providerId, _capability, args) => firstRunSetup.provider(providerId).accounts
    ? undefined : providerRuntimeSettings.prepareExecution(providerId, args)
};

const firstRunSetup = new FirstRunSetupService({
  runtimeSettings: providerRuntimeSettings,
  path: () => join(store.dataRoot, "first-run-setup.json"),
  hasWorks: () => store.listWorks().length > 0,
  hasProviderUsage: (providerId) => store.listSessions().some((session) => session.external?.provider === providerId),
  firstWorkSession: () => {
    const work = store.listWorks()[0];
    return work ? store.getWorkChatSession(work.id) : null;
  },
  findAssistantSession: () => store.listSessionsByAgent("assistant").find((session) =>
    session.sessionKind === "assistantChat" && !session.archived && !session.deletedAt),
  createAssistantSession: (providerId) => launchAgentSession({
    agent: store.ensureAssistantAgent(), providerId, title: "Corptie", prompt: ""
  }),
  ensureAssistantGreeting: (sessionId, language) => ensureFirstRunAssistantGreeting(store, sessionId, language),
  onDefaultChanged: (providerId) => {
    if (!providerId) return;
    agentProviderRegistry.defaultProviderId = providerId;
    backgroundAgentService.defaultProviderId = providerId;
    taskSummaryService.onProviderChanged();
    workChatOperationService.defaultProviderId = providerId;
    sessionCollaborationService.defaultProviderId = providerId;
  },
  providers: [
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
        if (codexEnvironmentHasActiveSession(codexEnvironmentRegistry.current)) {
          throw new Error("此 Provider 正在执行，请结束后再更改程序。");
        }
        await codexRuntime.close();
      } },
    { id: "claude-sdk", name: "Claude Code", discover: () => resolveExternalCommand("claude", { environmentVariables: ["CORPTIE_CLAUDE_PATH"] }),
      programDiscovery: new ProviderExecutableDiscovery({ budgetMs: 12000, perCandidateMs: 5000, maxCandidates: 8, preserveLegacySelection: true, candidates: () => [
        process.env.CORPTIE_CLAUDE_PATH, ...externalCommandCandidates("claude")
      ].filter(Boolean).map(path => ({ path, source: "cli" })) }),
      probe: createClaudeReplyProbe({ environment: async () => {
        await ensureCorptieClaudeRuntime({ environmentName, corptieHome: store.dataRoot, importAuthentication: false, bundledMemoryPath: bundledAgentMemoryPath,
          bundledSkillPath: bundledCollaborationSkillPath, bundledProjectToolsReferencePath: bundledProjectToolsetReferencePath });
        return providerRuntimeSettings.executionEnvironment("claude-sdk", selectedCredentialEnvironment(process.env, "claude-sdk", providerRuntimeSettings.sources["claude-sdk"]));
      } }),
      prepare: async () => {
        await ensureCorptieClaudeRuntime({ environmentName, corptieHome: store.dataRoot, importAuthentication: false, bundledMemoryPath: bundledAgentMemoryPath,
          bundledSkillPath: bundledCollaborationSkillPath, bundledProjectToolsReferencePath: bundledProjectToolsetReferencePath });
        setProviderRuntimeReadiness("claude-sdk", { state: "ready" });
      },
      configure: async (path) => { assertSetupPathChangeAllowed("claude-sdk", path); } },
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
        assertSetupPathChangeAllowed("openclacky", path);
        const current = firstRunSetup.command("openclacky", () => resolveExternalCommand("openclacky", {
          environmentVariables: ["OPENCLACKY_COMMAND"], extraCandidates: [resolveOpenClackyCommand()]
        }));
        if (current !== path) managedOpenClackyRuntime?.stop();
      } }
  ]
});
function assertSetupPathChangeAllowed(providerId, path) {
  const saved = firstRunSetup.state.providers?.[providerId];
  const previous = saved?.configuredPath ?? (saved?.confirmed ? saved.path : null);
  if (previous === path) return;
  if (store.listSessions({ archived: false }).some((session) => session.external?.provider === providerId && sessionHasActiveRun(session))) {
    throw new Error("该执行引擎正在运行，请等待当前请求结束后再更改程序。");
  }
}

workChatOperationService = new WorkChatOperationService({
  store,
  workService,
  contextService: workChatContextService,
  workSessionStartApplicationService: {
    start: (command) => workSessionStartApplicationService.start(command)
  },
  defaultProviderId: agentProviderRegistry.defaultProviderId
});
sessionCollaborationService = createSessionCollaborationComposition({
  store,
  workService,
  artifactService,
  collaborationCore,
  getWorkSessionStartApplicationService: () => workSessionStartApplicationService,
  defaultProviderId: agentProviderRegistry.defaultProviderId
});
const { setProviderRuntimeReadiness, decorateSessionForClient } = createSessionReadinessProjection({
  readVerificationPause:id=>verificationBudgetService.pausedForSession(id),
  readMailboxSummary: sessionId => {
    const logical = store.getLogicalSessionByLegacySessionId(sessionId) ?? store.getLogicalSession(sessionId);
    return logical ? sessionMailbox.summary(logical.logicalSessionId) : null;
  },
  store, agentProviderRegistry, scheduleStateSyncPublish,
  readBindingProbe: () => sessionBindingReadinessProbe,
  readFallbackBindingReadiness: (logicalSessionId) => emptyCodexBindingPreflight.readiness(logicalSessionId)
});
const providerToolMaterializationPort = new RegistryToolMaterializationPort({
  registry: agentProviderRegistry
});
const toolHostMaterializationCoordinator = new ToolHostMaterializationCoordinator({
  store,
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
  resolveCurrentBinding: (logicalSessionId) => {
    const logical = store.getLogicalSession(logicalSessionId);
    const bindingId = logical?.activeBinding?.bindingId ?? null;
    return bindingId ? resolveToolHostBinding(logicalSessionId, bindingId) : null;
  }
});
toolHostService = new ToolHostService({
  resolveInvocation: createSessionToolContextResolver({ store, collaborationCore, resolveToolHostBinding }),
  registry: agentProviderRegistry,
  catalog: hostToolCatalog,
  coordinator: toolHostMaterializationCoordinator,
  materializationPort: publicToolMaterializationPort,
  skillMcpGateway,
  recordRuntimeEvent: (event) => store.recordSkillRuntimeEvent(event),
  requestRetiredChildDiscard: input => sessionCollaborationService.requestChildDiscard({ sessionId: input.scope.logicalSessionId,
    providerBindingId: input.scope.providerBindingId }, input.actorId, {
    childTaskId: input.arguments.child_task_id, idempotencyKey: input.arguments.idempotency_key,
    artifactDisposition: input.arguments.artifact_disposition, stopRunning: input.arguments.stop_running,
    cancelStartup: input.arguments.cancel_startup, deleteAssociatedTasks: input.arguments.delete_associated_tasks,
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
    readSessionUsage: async (reference) => store.getSessionContextUsage(reference.sessionId)?.context ?? null,
    bindWorkspace: (input) => persistedProviderWorkspaceProof(store, input),
    inspectWorkspaceBinding: (input) => persistedProviderWorkspaceProof(store, input)
  }));
};

async function applyOpenClackyToolPlanAtTurnBoundary(binding, plan, request) {
  const metadata = {
    logicalSessionId: binding.logicalSessionId,
    providerBindingId: binding.providerBindingId,
    sessionId: binding.sessionId,
    sessionKind: binding.sessionKind,
    workId: binding.workId,
    taskId: binding.taskId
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

const sessionBindingRepository = new SessionBindingRepository({
  store,
  normalizeLegacySessionId: normalizeSessionId,
  resolveProviderId: (providerId, options = {}) => agentProviderRegistry.resolveId(providerId, options)
});
const {
  getTimelineReadPool, closeTimelineReadPool, getStoredSessionSnapshot,
  readSessionHistory, readSessionTimelineWindow, readStoredSessionDetail
} = createSessionTimelineReader({ store, requireSessionReference, decorateSessionForClient });
const { readSessionMessageReceipt, closeMessageReceiptReadPool } = createSessionMessageReceiptReader({
  getDatabasePath: () => store.dbPath
});
async function closeInteractiveReadPools() {
  await Promise.all([closeTimelineReadPool(), closeMessageReceiptReadPool()]);
}
const legacySessionHistoryRepairService = new LegacySessionHistoryRepairService({
  store,
  resolveReference: (sessionId) => sessionBindingRepository.resolve(sessionId),
  importers: new Map([
    ["codex-app-server", async (reference) => {
      const result = await codexRuntime.readThreadForLegacyHistoryRepair(reference.providerSessionId);
      return { items: mapCodexThreadToLegacyTimelineItems(result?.thread) };
    }]
  ])
});
const sessionApplicationService = createSessionApplicationComposition({
  readVerificationContext:id=>verificationBudgetService.contextForSession(id),
  store, agentProviderRegistry, sessionBindingRepository, toolHostService, toolMaterializationPort,
  requiredToolDomainsForSession,
  assertForkDispatchAllowed: (sessionId) => sessionForkService.assertCanDispatch(sessionId),
  assertSessionRecoveryMessageBoundary,
  recoverSession: (input) => sessionRecoveryCoordinator.recover(input),
  requireSessionReference, workChatContextService,
  resolveContextReferences: (sessionId, options) => sessionContextReferenceService.resolve(sessionId, options),
  artifactService, memoryRecallService, memoryTopicService, mcpAssignmentRevisionForAgent,
  resolveAssignedCapabilities: async (agentId, reference) => (await sessionAbilityPreferences.inspect(reference)).abilities
    .map(entry => ({ ...entry, enabled: entry.available && !entry.disabled })),
  ensureCollaborationAgentForSession, ensureLogicalRouteForProviderSession,
  sessionWithLogicalWorkspace, collaborationCore, emitEvent
});
observeSessionContextEvent = (context) => sessionApplicationService.observeSessionContextEvent(context);
const { interruptUnifiedSession, respondUnifiedSessionApproval, respondUnifiedSessionUserInput } = createSessionInteractionCommands({
  store, requireSessionReference, sessionApplicationService, providerEventIngestion,
  handleCommittedProviderTerminalLifecycle, sendUnifiedSessionMessage, emitEvent, now,
  mcpInteractions, childTaskDiscard: () => workService.childTaskDiscardService,coordinationDecisions:()=>coordinationDecisionService,
  onInterruptRequested: (entry) => {
    if(entry.reason==='parent_user_interrupt')recordManualChildStop(store,entry.sessionId,entry.turnId,entry.source);
    if(entry.reason==='user_interrupt'){
      if (!recordManualChildStop(store,entry.sessionId,entry.turnId,entry.source)) {
        checklistContinuationService?.pauseTurn(entry.sessionId,entry.turnId);
      }
    }
    verificationBudgetService.cancelSession(entry.sessionId);
    mcpInteractions.cancelSession(entry.logicalSessionId, entry.turnId, { revokeGrants: true });
    skillMcpGateway.cancelSession(entry.logicalSessionId, entry.turnId);
    if (entry.turnId) void skillMcpGateway.endTurn(entry.logicalSessionId, entry.turnId, "Interrupt")
      .catch(error => logError("mcp.interrupt", error));
    if (entry.turnId) turnExecutionProbe?.request(entry);
  }
});
const { handleProviderResponseDelayed, handleProviderResponseTimeout } = createProviderResponseHandlers({
  store, providerEventIngestion, sessionApplicationService,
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
turnExecutionProbe = createTurnExecutionProbe({ store, registry: agentProviderRegistry,
  enabled: !developmentPreview,
  bindings: sessionBindingRepository, ingestion: providerEventIngestion,
  onRunning: (entry) => providerTurnResponseWatchdog.confirmRunning(entry),
  onUncertain: (entry) => handleProviderResponseDelayed({ ...entry, warningKind: "execution_unknown" }),
  onTerminal: handleCommittedProviderTerminalLifecycle, now });
// Re-arm only current unfinished turns after startup; no Provider history scan,
// model prompt, resume, or replay is performed here.
function restoreTurnExecutionProbes() {
  for (const row of store.selectAll(`SELECT session_id, binding_id, turn_id, routing_version
    FROM session_turns WHERE execution_status IN ('running', 'blocked')`)) {
    const reference = sessionBindingRepository.resolve(row.session_id);
    if (reference?.bindingId !== row.binding_id || reference.routingVersion !== row.routing_version) continue;
    turnExecutionProbe.observe({ event: { ...reference, turnId: row.turn_id, type: "turn.started" }, binding: reference });
  }
}
sessionRuntimeReleaseService = new SessionRuntimeReleaseService({
  store,
  sessionService: sessionApplicationService
});
sessionRecoveryCoordinator = createSessionRecoveryComposition({
  store, agentProviderRegistry, toolHostService,
  runBackgroundAgent: (input) => backgroundAgentService.run(input),
  sessionApplicationService, codexRuntime, prospectiveToolHostBinding,
  toolHostMaterializationCoordinator, emitEvent
});
const { toolBootstrapBindingPreflight, emptyCodexBindingPreflight } = createProviderStartupPreflights({
  store, toolHostMaterializationCoordinator, sessionRecoveryCoordinator,
  requireSessionReference, sessionApplicationService
});
sessionBindingReadinessProbe = new SessionBindingReadinessProbe({
  // Composition precedes Store.initialize(); restore only during startup
  // maintenance (or the first admitted request) after the Store is open.
  preparationLimits: { deferRestore: true },
  preparationPersistence: {
    read: () => store.getRuntimeState("session-preparations/v1"),
    write: snapshot => store.setRuntimeState("session-preparations/v1", snapshot)
  },
  resolveReference: async sessionId => {
    const reference = await sessionApplicationService.referenceFor(sessionId);
    const materialization = reference.logicalSessionId && reference.bindingId
      ? store.getSessionToolCatalogMaterialization(reference.logicalSessionId, reference.bindingId) : null;
    return { ...reference, readinessContractRevision: materialization ? JSON.stringify([
      materialization.appliedVersion, materialization.appliedCatalogVersion,
      materialization.providerReceipt?.providerDefinitionsHash, materialization.providerReceipt?.providerRevision
    ]) : null,
      readinessRuntimeEpoch: agentProviderRegistry.get(reference.providerId).readinessEpoch?.(reference) ?? null };
  },
  probe: (sessionId, context) => sessionApplicationService.probeBindingReadiness(sessionId, context),
  recoverMissing: createAutomaticSessionRecovery({
    recover: async input => {
      const result = await sessionRecoveryCoordinator.recover(input);
      if (result.state === "committed") scheduleAgentWorkDrain(result.sessionId);
      return result;
    },
    resolveReference: id => sessionApplicationService.referenceFor(id)
  }),
  onChanged: (sessionId) => store.touchSessionProjectionDependency(sessionId)
});

const workInitializationService = createWorkInitializationComposition({
  store, workService, sessionApplicationService, workDiscussionService, agentProviderRegistry,
  getDefaultProviderId: () => agentProviderRegistry.defaultProviderId
});
platformOperationService = createPlatformOperationComposition({
  store, workService, sessionApplicationService, artifactService,
  workDiscussionService, agentProviderRegistry, workInitializationService,
  collaborationCore, platformConfirmationService, sessionRuntimeReleaseService,
  listSessions: (input) => listGatewaySessions(input),
  startWorkSession: (command) => workSessionStartApplicationService.start(command),
  launchAgentSession: (input) => launchAgentSession(input),
  getDefaultProviderId: () => agentProviderRegistry.defaultProviderId,
  emitEvent
});
const sessionContextReferenceService = new SessionContextReferenceService({
  store,
  onChanged: change => detailServiceFor(store, detailMigration).invalidate(change),
  readSessionDetail: (sessionId) => readStoredSessionDetail(requireSessionReference(sessionId))
});
const foundationModelSettings = new FoundationModelSettings(store.dataRoot);
const backgroundAgentService = new BackgroundAgentService({
  getModelSettings: () => foundationModelSettings.value,
  isEnabled: () => !developmentPreview,
  registry: agentProviderRegistry,
  defaultProviderId: agentProviderRegistry.defaultProviderId,
  resolveProviderId: (provider) => resolveSessionProviderId(provider),
  resolveAgentContext: (agentId, { intent } = {}) => agentContextService.buildAgentContext(agentId, { intent }),
  onCompletionDelivery: input => {
    const owner = sessionMailbox.logical(input.recipientSessionId);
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
const initialMessageTitleService = new InitialMessageTitleService({ store, backgroundAgent: backgroundAgentService,
  renameTask: (id, patch) => workService.updateTask(id, patch), emitEvent });
const taskSummaryService = new TaskSummaryService({ store, backgroundAgent: backgroundAgentService,
  isEnabled: () => !developmentPreview });
skillRegistryService.setDiscoveryAssistant(createSkillPackageDiscoveryAssistant({
  backgroundAgent: backgroundAgentService
}));
const projectCodeProduction = createProjectCodeProductionComposition({
  store, runIsolationCoordinator, backgroundAgentService,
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
  requireSessionReference,
  store
});
benchmarkControlPlane = createBenchmarkControlPlaneComposition({
  store, artifactService, sessionApplicationService, turnObservability,
  runIsolationCoordinator, projectToolsetProduction,
  projectCodeStartupReceipts, projectCodeApplicationService
});
const {
  sessionWorkspaceCoordinator, sessionProviderSwitchCoordinator,
  sessionWorktrees, sessionWorkspaceOperations: composedSessionWorkspaceOperations
} = createSessionWorkspaceComposition({
  store, agentProviderRegistry, sessionBindingRepository, collaborationCore,
  ensureCollaborationAgentForSession, toolHostService, sessionApplicationService,
  codexRuntime, prospectiveToolHostBinding, toolHostMaterializationCoordinator,
  gitWorkspaces, workspaceInventory, emitEvent
});
sessionWorkspaceOperations = composedSessionWorkspaceOperations;
const { generateSessionCommitMessage, generateUnownedWorktreeCommitMessage } = createCommitMessageOperations({
  store, sessionApplicationService, sessionBindingRepository, backgroundAgentService,
  assertWorkspaceRouteUsable
});
const { projectToolsetStatusForPath } = createProjectToolsetStatusReader({
  projectToolsets,
  readInitializationStatus: (...args) => projectToolsetInitializer.status(...args),
  getProduction: () => projectToolsetProduction,
  runtimeSourceIdentity
});
let worktreeAutoFollowService;
const projectWorktreeStatusReader = createProjectWorktreeStatusReader({
  store, requireSessionReference, ensureLogicalRouteForProviderSession,
  projectToolsetAuthenticatedSession, projectToolsetStatusForPath,
  projectToolsets, gitWorkspaces, gitHubPushes,
  readAutoFollow: id => worktreeAutoFollowService?.state(id) ?? { enabled: false, status: "off" },
  readLatestJob: id => {
    const job = store.getLatestWorktreeIntegrationJob(id);
    return job && ["awaiting_confirmation", "queued", "running", "paused", "failed", "cancellation_requested", "replanning"].includes(job.status)
      ? worktreeIntegrationJobService.get(job.id) : null;
  }
});
const { resolveProjectContext, performProjectDevelopmentServiceAction, performProjectWorkspaceAction } = createProjectActionHandlers({
  store, gitWorkspaces, projectToolsets, gitCommitProtection, gitHubPushes,
  markdownCommitPolicy: new MarkdownCommitPolicyService({store,gitWorkspaces,artifactService}),
  rebuildAndRestartProjectService, generateUnownedWorktreeCommitMessage,
  resolveProjectCommitProtection: (...args) => resolveProjectCommitProtection(...args)
});
const projectApplicationService = new ProjectApplicationService({
  resolveProject: resolveProjectContext,
  inspectWorkspaces: (project, options = {}) => gitWorkspaces.projectStatusForPath(
    project.mainPath,
    project.id,
    options
  ),
  inspectWorkspacePushStatus: (_project, workspace) => gitHubPushes.status({
    workingDirectory: workspace.path
  }),
  inspectDevelopmentService: (project) => projectToolsetStatusForPath(project.mainPath),
  performDevelopmentServiceAction: performProjectDevelopmentServiceAction,
  performWorkspaceAction: performProjectWorkspaceAction
});
const { controlPlaneSnapshot, readControlPlaneEntity, presentTaskForClient } = createControlPlaneProjection({
  store, environmentName, decorateSessionForClient
});
const { readSessionUsage, getGatewayUsage } = createSessionUsageReader({
  store, sessionApplicationService, readOnly: developmentPreview,
  publishTimeline: (sessionId) => clientDeviceGateway?.events.publishTimeline(sessionId),
  resetForecastForSession: (session) => session.external?.provider === "codex-app-server"
    ? codexResetForecastMonitor?.snapshot() ?? null : null
});
const { sessionDeletionPlan, sessionWorkspaceRecoveryStatus } = createSessionWorkspaceInspection({
  store, gitWorkspaces, assertWorkspaceRouteUsable, createGitWorkspaceSnapshot
});
const taskWorkspaceService = new TaskWorkspaceService({
  store,
  requireProject: (repositoryId) => projectApplicationService.requireProject(repositoryId),
  inspectProject: (mainPath, repositoryId, options) => gitWorkspaces.projectStatusForPath(mainPath, repositoryId, options),
  ensureWorktree: (input) => gitWorkspaces.ensureTaskWorktreeForProject(input),
  restoreMissingWorktree: (input) => gitWorkspaces.restoreMissingWorktree(input)
});
const { inspectTaskWorktree, removeTaskDeletionWorktree, reclaimTaskWorktree } = createTaskWorktreeOperations({
  store, gitWorkspaces, projectApplicationService, emitEvent
});
const {
  commitMessageForProjectWorktree, resolveProjectCommitProtection,
  mergeProjectWorktree, restartProjectWorktree, commitProjectWorktree,
  prepareProjectWorktreeCommit, generateProjectWorktreeCommitMessage
} = createProjectWorktreeGitOperations({
  store, gitWorkspaces, gitCommitProtection, projectToolsets,
  generateSessionCommitMessage, generateUnownedWorktreeCommitMessage,
  rebuildAndRestartProjectService, projectWorktreeStatus
});
const { prepareGitHubPush, generateGitHubPushCommitMessage, confirmGitHubPush } = createSessionGitHubPushOperations({
  sessionApplicationService, gitHubPushes, projectWorkingDirectoryForSession,
  generateSessionCommitMessage, emitEvent
});
const { completeProjectWorktree, operateProjectWorktree } = createProjectWorktreeOperations({
  store, gitWorkspaces, projectToolsets, collaborationCore,
  resolveProjectCommitProtection, commitMessageForProjectWorktree,
  rebuildAndRestartProjectService, emitEvent
});
const {
  taskDeletionService, taskExecutionOrchestrator: composedTaskExecutionOrchestrator,
  restartTaskForEntityRoutes, setTaskArchivedForEntityRoutes
} = createTaskExecutionComposition({
  store, inspectTaskWorktree, removeTaskDeletionWorktree,
  sessionApplicationService, artifactService, emitEvent,
  workService, sessionRuntimeReleaseService, sessionWorktrees,
  ensureTaskWorkspace,
  cancelTaskStartup: taskId => workSessionStartApplicationService.cancelForTaskDeletion(taskId),
  cleanupTaskExecutionSpaces: taskId => workSessionStartApplicationService.managedSandboxCoordinator?.cleanupForTaskDeletion(taskId),
  cancelTaskIntegration: async (jobId, { actor, taskId }) => {
    const job = store.getWorktreeIntegrationJob(jobId);
    if (!job) return;
    const task = store.getTask(taskId);
    if (actor?.type === "parent_session" && job.workId && job.workId !== task?.work_id) throw Object.assign(new Error("集成作业不在当前 Work。"), { code: "TASK_DELETE_FORBIDDEN" });
    return worktreeIntegrationJobService.cancel(jobId);
  }
});
taskExecutionOrchestrator = composedTaskExecutionOrchestrator;
const shadowSessionService = new ShadowSessionService({ store, emitEvent,
  createSession: (...args) => createSessionThroughApplication(...args),
  deleteSession: id => sessionApplicationService.deleteSession(id, { source: "coordination-shadow-reclamation" }),
  recoverSession: id => {
    const logical = store.getLogicalSession(id), session = logical && store.getSession(logical.legacySessionId);
    return sessionRecoveryCoordinator.recover({ logicalSessionId: id, providerId: session?.provider,
      idempotencyKey: `shadow-binding-recovery:${id}:${logical?.routingVersion}`, reason: "SHADOW_BINDING_UNAVAILABLE" });
  } });
sessionChannelService.resolveDelegatedRecipient = envelope => shadowSessionService.channelRecipient(envelope);
scheduledSessionTaskService.executionOwner = (id, actor) => ({ ...shadowSessionService.captureAutomationOwner(id, actor),
  ...verificationBudgetService.captureAutomationOwner(id, actor) });
scheduledSessionTaskService.resolveRoute = async (id, task) => {
  const ownerId = shadowSessionService.automationOwner(task);
  if (!ownerId) return resolveScheduledSessionRoute(id);
  const target = await shadowSessionService.readyRecipient(ownerId);
  return resolveScheduledSessionRoute(target.sessionId);
};
sessionMailbox.resolveAutomationRecipient = operation => {
  const task = store.getScheduledSessionTask(operation.source?.scheduledTaskId);
  const ownerId = shadowSessionService.automationOwner(task);
  if (!ownerId) return null;
  const target = shadowSessionService.resolveRecipient(ownerId);
  if (target.status !== "ready") {
    void shadowSessionService.requestRecovery(ownerId);
    throw Object.assign(new Error("汇总影子正在恢复，后台结果保留在邮箱。"), { code: "SHADOW_SESSION_PREPARING" });
  }
  return target.sessionId;
};
taskCoordinationService = new TaskCoordinationService({ store, collaboration: sessionCollaborationService, emitEvent,
  shadow: shadowSessionService,
  mailbox: sessionMailbox, deletion: taskDeletionService,
  changed: taskId => { if (taskId) emitEvent("TaskChanged", { taskId, action: "coordination-state",
    entity: { ...store.getTask(taskId), coordinationDispatches: store.listTaskCoordinationDispatches(taskId) } }); } });
sessionCollaborationService.taskCoordinationService = taskCoordinationService;
taskCoordinationService.verificationBudget = verificationBudgetService;
shadowSessionService.onRecovered = mainId => {
  taskCoordinationService.resumeManagement(mainId);
  shadowSessionService.recover(sessionMailbox, mainId);
  taskCoordinationService.scheduleReports();
  if (childTaskDeliveryService) for (const row of store.selectAll(`SELECT d.operation_id FROM child_task_delivery_operations d
    JOIN coordination_shadow_reclamation r ON r.task_id=d.child_task_id
    WHERE r.main_session_id=? AND d.state='blocked' LIMIT 100`, [mainId])) {
    const operation = childTaskDeliveryService.repository.getOperation(row.operation_id);
    void shadowSessionService.deliveryBlocked(operation, sessionMailbox).catch(error => logError("shadow.delivery.recovery", error));
  }
  void tickAgentWorkQueue().catch(error => logError("shadow.recovered", error));
};
sessionMailbox.reconcileCoordination = operation => {
  if (!["shadow_request", "shadow_requirement", "shadow_report", "parent_report", "shadow_decision", "shadow_delivery_blocked"].includes(operation.source?.coordinationPurpose)) return;
  const session = store.getSession(operation.sessionId), task = session?.taskId && store.getTask(session.taskId);
  const main = task?.current_session_id && store.getLogicalSessionByLegacySessionId(task.current_session_id);
  if (main) shadowSessionService.reconcileMailbox(sessionMailbox, main.logicalSessionId);
};
checklistContinuationService=new ExecutionChecklistContinuationService({store,checklists:executionChecklistService,mailbox:sessionMailbox,
  coordinator:taskCoordinationService,budget:verificationBudgetService,emitEvent,readOnly:developmentPreview});
coordinationDecisionService=new CoordinationDecisionService({store,shadow:shadowSessionService,mailbox:sessionMailbox,continuations:checklistContinuationService,emitEvent});
shadowSessionService.decisions=coordinationDecisionService;shadowSessionService.continuations=checklistContinuationService;shadowSessionService.checklists=executionChecklistService;
shadowSessionService.progress=taskCoordinationService.progress;
taskCoordinationService.progress.checklists=executionChecklistService;taskCoordinationService.progress.decisions=coordinationDecisionService;
sessionApplicationService.coordinationTurns = new CoordinationTurnService({
  store, registry: agentProviderRegistry, planner: backgroundAgentService,
  dispatch: taskCoordinationService, contextRead: contextReadService, artifacts: artifactService,checklists:executionChecklistService,continuations:checklistContinuationService, emitEvent, resolveReference: requireSessionReference,
  onTerminal: ({ reference, turnId, status }) => handleCommittedProviderTerminalLifecycle({
    event: { type: `turn.${status}`, turnId, source: "host-coordination" },
    projection: { session: store.getSession(reference.sessionId), terminalStatus: status },
    logicalRoute: store.getLogicalSession(reference.logicalSessionId)
  })
});
sessionApplicationService.workChatReadOnlyTurns = new WorkChatReadOnlyTurnService({
  store, registry: agentProviderRegistry, planner: backgroundAgentService, emitEvent,
  onTerminal: ({ reference, turnId, status }) => handleCommittedProviderTerminalLifecycle({
    event: { type: `turn.${status}`, turnId, source: "host-readonly-discussion" },
    projection: { session: store.getSession(reference.sessionId), terminalStatus: status },
    logicalRoute: store.getLogicalSession(reference.logicalSessionId)
  })
});
const coordinationRequestService = new CoordinationRequestService({ store,
  forgetQueued: (...args) => forgetRuntimeQueuedWork(...args),
  resolveMessage: async (reference, message) => ({ ...message, images: await Promise.all((message.images ?? []).map(async image => {
    const stored = await chatResourceService.readImage(reference, image.managedPath);
    return { ...image, absolutePath: stored.path, mimeType: stored.mimeType };
  })) }),
  buildContext: (reference, message, source) => sessionApplicationService.resolveMessageContext(reference, { message, source }),
  turns: sessionApplicationService.coordinationTurns, resolveReference: requireSessionReference, emitEvent,
  createSession: (...args) => createSessionThroughApplication(...args),
  deleteSession: id => sessionApplicationService.deleteSession(id, { source: "coordination-request-reclamation" }) });
sessionApplicationService.coordinationRequests = coordinationRequestService;
sessionApplicationService.coordinationTurns.requests = coordinationRequestService;
taskCoordinationService.requests = coordinationRequestService;
taskCoordinationService.unresolvedReviewError = mainId => sessionApplicationService.coordinationTurns.recoverableShadowReviews(mainId).next().value?.code;
workService.controlCoordinationRequest = (mainId, requestId, action) => action === "cancel"
  ? coordinationRequestService.cancel(mainId, requestId) : coordinationRequestService.retry(mainId, requestId);
workService.recoverCoordinationShadow = async mainId => {
  const result = await shadowSessionService.requestRecovery(mainId, { force: true });
  shadowSessionService.recover(sessionMailbox, mainId);
  if (result) sessionApplicationService.coordinationTurns.recoverPendingShadowReviews(
    (sessionId, operationId) => sessionMailbox.wake(sessionId, operationId), mainId);
  taskCoordinationService.scheduleReports();
  return { recovered: Boolean(result), shadow: shadowSessionService.summary(mainId) };
};
workService.assertCoordinationCanEnable = task => sessionApplicationService.coordinationTurns.assertCanEnable(task);
workService.onCoordinationChanged = taskId => {
  sessionApplicationService.coordinationTurns.policyChanged(taskId);
  taskCoordinationService.handleModeChanged(taskId);
  const sessionId = store.getTask(taskId)?.current_session_id;
  const main = sessionId && store.getLogicalSessionByLegacySessionId(sessionId);
  if (main) coordinationRequestService.migrateQueued(main.logicalSessionId);
};
toolHostService.assertExecutionAllowed = input => {
  const id = input.metadata?.logicalSessionId;
  if (id && input.executionEffect !== "read" && sessionApplicationService.coordinationTurns.enabled(requireSessionReference(id))) {
    throw Object.assign(new Error("协调会话可以执行已声明的只读查询；开发写入请派发给子任务。"), {
      code: "COORDINATION_WRITE_REQUIRES_DISPATCH", statusCode: 403
    });
  }
};
({ workSessionStartupCoordinator, workSessionStartApplicationService } = createWorkSessionStartupComposition({
  store, workService, agentProviderRegistry, sessionApplicationService,
  forkContextForTask: (taskId) => sessionForkService.contextForTask(taskId),
  prepareConversationForkWorkspace: (...args) => prepareConversationForkWorkspace(...args),
  ensureTaskWorkspace,
  createProviderWorkSession: (input) => createProviderWorkSession(input),
  requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
  admitReliableSessionMessage: (...args) => sessionMessageOperation.admitReliableMessage(...args),
  projectApplicationService, gitWorkspaces,
  projectCodeApplicationService, resolveSessionProviderId, emitEvent
}));
const { sessionForkService, prepareConversationForkWorkspace } = createSessionForkOperations({
  store, agentProviderRegistry, sessionApplicationService, workService,
  workSessionStartApplicationService, chatResourceService, collaborationCore,
  createSessionThroughApplication: (...args) => createSessionThroughApplication(...args),
  emitEvent, createForkWorktree,
  cleanupArtifactCommitHook: cleanupRepositoryArtifactCommitHook
});
const { projectWorktreeIntegrationService, worktreeIntegrationJobService } = createWorktreeIntegrationServices({
  onDispatchReleased: worktreeIds => {
    for (const id of worktreeIds) {
      for (const session of store.listLogicalSessionsByWorkspaceId(id)) scheduleAgentWorkDrain(session.legacySessionId);
    }
  },
  store, projectApplicationService, gitWorkspaces, gitHubPushes, gitCommitProtection,
  workService, artifactService, agentProviderRegistry, startPreparedWorkSession,
  admitReliableSessionMessage: (...args) => sessionMessageOperation.admitReliableMessage(...args),
  prepareConflictSession: async sessionId => {
    try {
      return await sessionApplicationService.prepareExecution(sessionId);
    } catch (error) {
      if (!["PROVIDER_SESSION_UNAVAILABLE", "PROVIDER_EMPTY_THREAD_UNRECOVERABLE"].includes(error?.code)) throw error;
      const reference = requireSessionReference(sessionId);
      await sessionRecoveryCoordinator.recover({
        logicalSessionId: reference.logicalSessionId,
        providerId: reference.providerId,
        idempotencyKey: `integration-binding-recovery:${reference.bindingId}`,
        reason: error.code
      });
      return sessionApplicationService.prepareExecution(sessionId);
    }
  },
  emitEvent, presentTaskForClient,
  authorizeAutomaticFollow: job => worktreeAutoFollowService?.authorizes(job) === true
});
worktreeAutoFollowService = new WorktreeAutoFollowService({
  store, readDetail: id => projectWorktreeStatusReader.worktreeDetail(id), jobs: worktreeIntegrationJobService,
  readHead: path => gitWorkspaces.gitOutput(path, ["rev-parse", "--verify", "HEAD"]),
  onEvent: emitEvent
});
childTaskDeliveryService = new ChildTaskDeliveryService({store,gitWorkspaces,jobs:worktreeIntegrationJobService,
  artifactService,deletionService:taskDeletionService,prepareProtection:path=>gitCommitProtection.resolve(path),onEvent:emitEvent});
taskCompletionService.childDelivery = childTaskDeliveryService;
workService.childTaskDeliveryService = childTaskDeliveryService;
shadowSessionService.deliverChild = taskId => childTaskDeliveryService.requestShadowDelivery(taskId);
childTaskDeliveryService.onShadowBlocked = operation => {
  void shadowSessionService.deliveryBlocked(operation, sessionMailbox)
    .catch(error => console.warn(`[shadow-delivery-report] ${error.code ?? error.message}`));
};
const childTaskReclamationService = new ChildTaskReclamationService({ store, artifacts:artifactService, resources: chatResourceService,beforePurge:taskId=>checklistContinuationService.recordDeliveredChild(taskId) });
childTaskDeliveryService.reclaimChild = taskId => childTaskReclamationService.schedule(taskId);
worktreeIntegrationJobService.authorizeShadowDelivery = id => {
  try { return childTaskDeliveryService.assertAuthority(id).actor.type === "shadow_session"; } catch { return false; }
};
workService.taskCompletionService = taskCompletionService;
const {
  syncSessionChannelDeliveriesIntoAgentWorkQueue,
  syncCollaborationDeliveriesIntoAgentWorkQueue,
  resolveCollaborationDeliveryRoute
} = createCollaborationDeliveryQueue({
  store, sessionChannelService, collaborationCore, collaborationDispatcher, channelMailbox,
  collaborationDeliveryRouteResolver, emitEvent, scheduleAgentWorkDrain,
  registerRuntimeQueuedWork: (...args) => registerRuntimeQueuedWork(...args),
  moveRuntimeQueuedWork: (...args) => moveRuntimeQueuedWork(...args)
});
const { resolveCollaborationConfirmation, resolveSessionChannelRequest } = createCollaborationConfirmationCommands({
  collaborationCore, sessionChannelService, sessionCollaborationService, emitEvent,
  syncCollaborationDeliveriesIntoAgentWorkQueue, syncSessionChannelDeliveriesIntoAgentWorkQueue
});
const {
  continuePendingWorkspaceTransition, continuePendingProviderSwitch,
  enqueueWorkspaceContinuationSafely, reconcileMovedWorkspaceRoutes
} = createPostTurnWorkspaceOperations({
  store, workspaceTransitionRuntimeForLogicalSession, sessionBindingRepository,
  sessionProviderSwitchCoordinator, workspaceContinuationCoordinator,
  emitEvent
});
const { createSessionThroughApplication } = createSessionCreationOperation({
  store, sessionApplicationService, sessionForkService, sessionTitleReservations,
  desiredToolDomainIds, assertDirectory, emitEvent, sendUnifiedSessionMessage
});
const {
  createProviderWorkSession, launchAgentSession, launchWorkChatSession,
  ensureWorkChatSession, reconcileWorkChatsAtStartup
} = createEntitySessionLaunchers({
  store, workService, collaborationCore, workChatContextService, workDiscussionService,
  agentProviderRegistry, environmentName, resolveSessionProviderId, createSessionThroughApplication
});
const { listGatewaySessions, listGatewaySessionPage, describeGatewaySession, listGatewayWorkspaces } = createGatewayInventoryReader({
  store, decorateSessionForClient, now
});
const feishuGateway = new FeishuGatewayManager({
  store,
  listSessions: listGatewaySessions,
  describeSession: describeGatewaySession,
  listWorkspaces: listGatewayWorkspaces,
  createSession: createGatewaySession,
  getSnapshot: getUnifiedSessionSnapshot,
  getUsage: getGatewayUsage,
  sendMessage: sendUnifiedSessionMessage,
  interruptSession: interruptUnifiedSession,
  respondToApproval: respondUnifiedSessionApproval,
  respondToCollaborationConfirmation: resolveCollaborationConfirmation
});

const {
  registerRuntimeQueuedWork, forgetRuntimeQueuedWork, moveRuntimeQueuedWork,
  runtimeQueuePosition, drainAgentWork, tickAgentWorkQueue
} = createRuntimeAgentWorkQueue({
  store, collaborationCore, sessionChannelService, collaborationDispatcher, channelMailbox, sessionMailbox,
  providerDispatchDecision: (item) => {
    const id = store.getSession(item.sessionId)?.external?.provider;
    return !id || firstRunSetup.isEnabled(id) ? { allowed: true }
      : { allowed: false, code: "PROVIDER_DISABLED", kind: "paused", message: "执行引擎已关闭，排队请求已暂停。" };
  },
  workspaceContinuationCoordinator, inspectCollaborationSession, resolveCollaborationDeliveryRoute,
  scheduleAgentWorkDrain, dispatchSessionChannelDelivery, sendUnifiedSessionMessage, emitEvent,
  syncSessionChannelDeliveriesIntoAgentWorkQueue, syncCollaborationDeliveriesIntoAgentWorkQueue,
  isWorkspaceMutationActive: sessionId => automaticWorktreeMutationActive(store, { sessionId }),
  inspectWorkspaceDispatchBlocker: sessionId => conversationWorktreeBlocker(store, agentProviderRegistry, {sessionId})
});
async function cancelQueuedUserMessage(sessionId, taskId) {
  const reference = await requireAsyncSessionReference(sessionId);
  const request = await domainStore.getCoordinationRequestForUserOperation(taskId);
  if (request) return coordinationRequestService.cancel(reference.logicalSessionId, request.request_id);
  const routedSessionId = reference.sessionId;
  const task = await domainStore.cancelQueuedUserMessage({ sessionId: routedSessionId, taskId });
  if (!task) {
    const error = new Error("This message is no longer queued.");
    error.code = "SESSION_BUSY";
    throw error;
  }
  forgetRuntimeQueuedWork(routedSessionId, taskId);
  emitEvent("AgentWorkCompleted", { sessionId: routedSessionId, task }, {
    sessionId: routedSessionId, source: task.source
  });
  scheduleAgentWorkDrain(routedSessionId);
  return task;
}

async function withdrawUserMessage(sessionId, messageId) {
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
  collaborationCore, codexRuntime, resolvedNewCodexRuntimeConfig,
  collaborationThreadOptionsWithAgentContext, withPersistedCodexToolConfirmation,
  codexAppServerSessionCapabilities
});

function now() {
  return new Date().toISOString();
}

const providerSessionRouteBootstrap = createProviderSessionRouteBootstrap({
  store, inspectGitWorkspace,
  defaultWorkspacePath, normalizeSessionId, codexPermissionsForSession
});
const sessionProviderAttachments = createSessionProviderAttachments({
  store, collaborationCore, ensureCollaborationAgentForSession,
  sessionToolMetadata, toolHostService, workChatContextService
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
    getStore: () => domainStore, afterCommit: callback => store.afterCommit(callback),
    eventLog, sseClients, now,
    onCommittedEvent: (type, payload, options = {}) => {
      const runtimePayload = options.sessionId ? { ...payload, sessionId: options.sessionId } : payload;
      for (const service of [verificationBudgetService, checklistContinuationService, childTaskDeliveryService, taskCoordinationService]) {
        try { Promise.resolve(service?.onRuntimeEvent(type, runtimePayload)).catch(error => logError("product-event.followup", error, { type })); }
        catch (error) { logError("product-event.followup", error, { type }); }
      }
    },
    getClientDeviceGateway: () => clientDeviceGateway,
    invalidateDetail: (type, payload, sessionId) => detailServiceFor(store, detailMigration).invalidateProductEvent(type, payload, sessionId),
    scheduleStateSyncPublish: () => scheduleStateSyncPublish(),
    requestTaskSummary: (taskId) => taskSummaryService.request(taskId),
    notifySessionEventListeners: (event) => notifySessionEventListeners(event),
    publishDshSessionEvent: (event) => dshLivePublisher.publishSessionEvent(event),
    handleScheduledWorkEvent: (type, task) => scheduledSessionTaskService.handleAgentWorkEvent(type, task),
    reconcileCompletedCollaborationWork: (task) => collaborationCore.reconcileCompletedAgentWork(task),
    reconcileConflictResolutionSession: (sessionId) => worktreeIntegrationJobService.reconcileConflictResolutionSession(sessionId),

  });
  return productEventPublisher;
}

function emitEvent(type, payload, options = {}) {
  return getProductEventPublisher().emitEvent(type, payload, options);
}

function resolveProviderEventBinding(event) {
  return managedProviderSessionProjection.resolveProviderEventBinding(event);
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

function withPersistedCodexToolConfirmation(reference, attachment = {}) {
  return sessionProviderAttachments.withPersistedCodexToolConfirmation(reference, attachment);
}
function requiredToolDomainsForSession(context = {}) {
  return resolveSessionToolDomainRequirements(context, {
    projectCodeRecommendationEnabled: PROJECT_CODE_MODEL_RECOMMENDATION_ENABLED
  });
}

function withWorkChatCodexContext(options, metadata) {
  return sessionProviderAttachments.withWorkChatCodexContext(options, metadata);
}

function withWorkChatClaudeContext(options, metadata) {
  return sessionProviderAttachments.withWorkChatClaudeContext(options, metadata);
}
async function readStoredSessionConversation(sessionId) {
  return store.getItems(sessionId, 500).flatMap((item) => {
    if (item.type === "userMessage") return [{ role: "user", text: item.text }];
    if (item.type === "agentMessage") return [{ role: "assistant", text: item.text }];
    return [];
  });
}

async function readStoredSessionTimeline(sessionId) {
  return store.getItems(sessionId, 500);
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
  const resolved = resolveSessionProviderId(normalized);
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
    defaults: normalizeNewSessionDefaults(store.settings().newSessionDefaults),
    normalizeSandbox: normalizeCodexSandbox,
    normalizeApprovalPolicy: normalizeCodexApprovalPolicy
  });
}

function prepareClaudeProviderSessionInput(input = {}) {
  return prepareClaudeLaunchInput(input, {
    defaults: normalizeNewSessionDefaults(store.settings().newSessionDefaults),
    normalizeSandbox: normalizeCodexSandbox,
    normalizeApprovalPolicy: normalizeCodexApprovalPolicy
  });
}

// Normalize display tags, historical aliases and registry IDs at the composition boundary.
function resolveSessionProviderId(provider) {
  const normalized = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const requested = normalized || store.settings().newSessionDefaults?.taskCreation?.providerId || "";
  return agentProviderRegistry.resolveId(requested, { useDefault: requested === "" });
}

async function startPreparedWorkSession(input) {
  return startPreparedWorkSessionWithAuthority(input, {
    store, workService, workSessionStartApplicationService
  });
}

async function createCodexProviderSession(input = {}) {
  return codexSessionCreator.create(input);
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


async function resolvePreparedWorkspaceRoute(logicalRoute, threadId) {
  const snapshot = await domainStore.readSessionExecutionContext({ sessionId: logicalRoute.legacySessionId, logicalSessionId: logicalRoute.logicalSessionId });
  const worktree = snapshot.worktree;
  logicalRoute = snapshot.logicalSession;
  return workspaceRoutePreparationCache.resolve({
    worktree,
    logicalSession: logicalRoute,
    providerThreadId: threadId,
    resolve: () => assertWorkspaceRouteUsable({
      worktree,
      logicalSession: logicalRoute,
      providerThreadId: threadId
    })
  });
}



async function getUnifiedSessionSnapshot(sessionId) {
  // Snapshot reads are strictly local and read-only. Provider callbacks
  // materialize state before publishing wake events.
  return getStoredSessionSnapshot(sessionId);
}


function requireSessionReference(sessionId) {
  const reference = sessionBindingRepository.resolve(sessionId);
  if (reference?.metadata?.session) return reference;
  const error = new Error("Session not found.");
  error.code = "SESSION_NOT_FOUND";
  throw error;
}


async function requireAsyncSessionReference(sessionId) {
  const data = await domainStore.getSessionReferenceData(sessionId);
  if (!data) throw Object.assign(new Error("Session not found."), { code: "SESSION_NOT_FOUND", statusCode: 404 });
  const { session, logical } = data;
  const binding = logical?.activeBinding;
  const providerId = binding?.providerId ?? agentProviderRegistry.resolveId(session.external?.provider, { useDefault: true });
  const providerSessionId = binding?.providerSessionId ?? session.external?.threadId ?? session.external?.sessionId ?? data.sessionId;
  if (!providerId || !providerSessionId) throw Object.assign(new Error("Session not found."), { code: "SESSION_NOT_FOUND", statusCode: 404 });
  return { sessionId: data.sessionId, logicalSessionId: logical?.logicalSessionId ?? null,
    requestedSessionId: data.requestedSessionId, bindingId: binding?.bindingId ?? null,
    providerId, providerSessionId, routingVersion: logical?.routingVersion ?? null,
    metadata: { session, providerMetadata: binding?.providerMetadata ?? {}, legacySessionId: data.sessionId } };
}



// Turn-change review/undo is Provider-neutral orchestration. Only the stored
// item normalisation knows the Provider id; see ProviderSessionLifecycle.
function manageCodexTurnChanges(reference, turnId, action) {
  return providerSessionLifecycle.manageTurnChanges(reference, turnId, action);
}


function projectSessionChannelMessageForSender(result) {
  const message = result?.message;
  if (!message?.messageId || !message.senderSessionId) return;
  sessionMailbox.notify(sessionMailbox.logical(message.recipientSessionId));
  emitEvent("SessionChannelMessageSent", {
    sessionId: message.senderSessionId,
    channel: result.channel,
    message,
    delivery: result.delivery ?? null
  }, {
    eventId: `session-channel-message-sent:${message.messageId}`,
    sessionId: message.senderSessionId,
    source: {
      type: "session_channel",
      channelId: result.channel?.channelId ?? message.channelId,
      messageId: message.messageId
    }
  });
}




const sessionMessageOperation = createSessionMessageOperation({
  store: domainStore, requireSessionReference: requireAsyncSessionReference, agentProviderRegistry, sessionChannelService,
  resolveSessionChannelRequest, collaborationCore, resolveCollaborationConfirmation,
  sessionBindingReadinessProbe, sessionApplicationService, emitEvent, now,
  decorateSessionForClient, chatResourceService, providerTurnResponseWatchdog,
  onTurnAccepted: (entry) => turnExecutionProbe.observe({ event: { ...entry, type: "turn.started" }, binding: entry }),
  ensureCollaborationAgentForSession, registerRuntimeQueuedWork,
  runtimeQueuePosition, publishProviderEventOutbox, scheduleAgentWorkDrain,
  stopChildren: createParentChildStop({store, readOnly:developmentPreview, interrupt:interruptUnifiedSession,
    notifyChild: child => emitEvent("TaskChanged",{action:"child-paused-by-user",entity:child})}),
  memoryTopicService,
  scheduleMemoryExtraction: (sessionId, reason) => memoryExtractionScheduler.request(sessionId, reason)
});

async function sendUnifiedSessionMessage(sessionId, input, source = { type: "desktop" }, options = {}) {
  const message = normalizeConversationMessage(input);
  if (message.mentions?.some(m => ["skill", "mcp"].includes(m.targetType))) {
    if (options.agentTask || !["desktop", "remote-client"].includes(source.type)) {
      throw Object.assign(new Error("Only user messages can activate installed abilities."), { code: "CAPABILITY_ACTIVATION_FORBIDDEN", statusCode: 403 });
    }
    const receipt = await sessionAbilityPreferences.activateMentions(sessionId, message.mentions);
    if (receipt) {
      const logicalSessionId = receipt.preferences.logicalSessionId;
      emitEvent("SessionAbilitiesChanged", { sessionId: logicalSessionId, receipt }, { sessionId: logicalSessionId });
    }
  }
  return sessionMessageOperation.sendUnifiedSessionMessage(sessionId, message, source, options);
}

function assertSessionRecoveryMessageBoundary(reference) {
  return sessionMessageOperation.assertSessionRecoveryMessageBoundary(reference);
}


function scheduleAgentWorkDrain(sessionId, latencyTrace = null, taskId = null) {
  if (taskId) registerRuntimeQueuedWork(sessionId, taskId);
  store.afterCommit(() => queueMicrotask(() => {
    logSessionMessageLatency(latencyTrace, "queue_drain_dispatched");
    drainAgentWork(sessionId).catch((error) => {
      logError("agent-work.drain", error, { sessionId, stage: "drain" });
      console.error(`[agent-work] session=${sessionId} drain failed: ${error.message}`);
    });
  }));
}





function configuredProviderResponseDelay(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}




function unifiedErrorStatus(error) {
  if (["SESSION_NOT_FOUND", "PROJECT_NOT_FOUND", "WORKSPACE_NOT_FOUND", "AGENT_PROVIDER_NOT_FOUND"].includes(error.code)) return 404;
  if (["INVALID_PROJECT_ACTION", "INVALID_READ_SEQUENCE", "UNSUPPORTED_REASONING_LEVEL"].includes(error.code)) return 400;
  if (["INVALID_MESSAGE", "NO_ACTIVE_RUN", "SESSION_BUSY", "SESSION_NOT_READY", "UNSUPPORTED_COMMAND", "CAPABILITY_UNSUPPORTED"].includes(error.code)) return 409;
  if (error.code === "FEISHU_SESSION_OCCUPIED") return 409;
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
  const logical = store.getLogicalSessionByLegacySessionId(sessionId);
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
  return projectWorktreeStatusReader.projectWorkingDirectoryForSession(sessionId);
}

async function projectToolsetStatus(sessionId) {
  return projectWorktreeStatusReader.projectToolsetStatus(sessionId);
}


async function rebuildAndRestartProjectService(workingDirectory, executionRoot = undefined) {
  return projectWorktreeStatusReader.rebuildAndRestartProjectService(workingDirectory, executionRoot);
}

async function projectWorktreeStatus(sessionId, options) {
  return projectWorktreeStatusReader.projectWorktreeStatus(sessionId, options);
}

async function ensureTaskWorkspace({ task, session = null, baseContext = null, startupTiming = null }) {
  return taskWorkspaceService.ensure({ task, session, baseContext, startupTiming });
}



const persistentRuntimeLifecycle = createPersistentRuntimeLifecycle({
  store, dshLivePublisher, taskSessionProjection, codexChoiceProjection,
  turnObservability, runtimeActivity, stateSyncPublisher, scheduledSessionTaskService,
  getResetForecastMonitor: () => codexResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime,
  claudeManager: claudeProviderRuntime.manager,
  closeTimelineReadPool: closeInteractiveReadPools, domainStore, activateStoredBackendLogging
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
  sessionChannelService, emitEvent, resolveCollaborationConfirmation, resolveSessionChannelRequest,
  projectSessionChannelMessageForSender, syncSessionChannelDeliveriesIntoAgentWorkQueue,
  sessionWorkspaceOperations, memoryOperationService, skillRegistryService, reportTaskAcceptanceForAgent,
  sessionContextReferenceService, scheduledSessionTaskService,
  scheduledSessionHttpActor, scheduledSessionHttpLogicalSessionId
});

const handleEntityRoutes = createEntityHttpRoutes({
  workInitializationService,
  workService, hubService, collaborationRouter, memoryExtractor, memoryRecallService,
  memoryLifecycleService, assistantService, workSessionStartApplicationService,
  agentProviderRegistry, launchAgentSession, workDiscussionService, ensureWorkChatSession,
  requestedProviderId, createSessionThroughApplication, backgroundAgentService,
  skillRegistryService, inspectTaskWorktree, reclaimTaskWorktree, taskDeletionService,
  restartTaskForEntityRoutes, setTaskArchivedForEntityRoutes, taskExecutionOrchestrator,
  taskCompletionService, sessionTitleReservations, emitEvent
});

const backendHttpPorts = Object.freeze({
  get readSessionMessageReceipt() { return readSessionMessageReceipt; },
  get detailWritesAllowed() { return detailMigration.detailWritesAllowed; },
  get detailActionService() { return detailActionService; },
  get clientDeviceGateway() { return clientDeviceGateway; },
  get sendJson() { return sendJson; },
  get developmentPreview() { return developmentPreview; },
  get clientCapabilities() { return clientCapabilities; },
  get backendStoreReady() { return backendStoreReady; },
  get store() { return store; },
  get taskCollaborationEdges() { return taskCollaborationEdges; },
  get foundationModelSettings() { return foundationModelSettings; },
  get rejectDevelopmentPreviewWrite() { return rejectDevelopmentPreviewWrite; },
  get memoryExtractionScheduler() { return memoryExtractionScheduler; },
  get handleFoundationModelUpdateHttpRequest() { return handleFoundationModelUpdateHttpRequest; },
  get agentProviderRegistry() { return agentProviderRegistry; },
  get backgroundAgentService() { return backgroundAgentService; },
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
  get sessionAbilityPreferences() { return sessionAbilityPreferences; },
  get emitEvent() { return emitEvent; },
  get handleEntityRoutes() { return handleEntityRoutes; },
  get handleDshHttpRequest() { return handleDshHttpRequest; },
  get sessionApplicationService() { return sessionApplicationService; },
  get listGatewaySessions() { return listGatewaySessions; },
  get readStoredSessionConversation() { return readStoredSessionConversation; },
  get readStoredSessionTimeline() { return readStoredSessionTimeline; },
  get now() { return now; },
  get createSessionThroughApplication() { return createSessionThroughApplication; },
  get publishDshPromptStart() { return publishDshPromptStart; },
  get sendUnifiedSessionMessage() { return sendUnifiedSessionMessage; },
  get cancelQueuedUserMessage() { return cancelQueuedUserMessage; },
  get deleteUserMessage() { return deleteUserMessage; },
  get withdrawUserMessage() { return withdrawUserMessage; },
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
  get configureChoiceParserRuntime() { return configureChoiceParserRuntime; },
  get codexRuntime() { return codexRuntime; },
  get handleFeishuHttpRequest() { return handleFeishuHttpRequest; },
  get feishuGateway() { return feishuGateway; },
  get handleSessionTimelineHttpRequest() { return handleSessionTimelineHttpRequest; },
  get getStoredSessionSnapshot() { return getStoredSessionSnapshot; },
  get getTimelineReadPool() { return getTimelineReadPool; },
  get readSessionUsage() { return readSessionUsage; },
  get readSessionHistory() { return readSessionHistory; },
  get readSessionTimelineWindow() { return readSessionTimelineWindow; },
  get publishStateChangesIfNeeded() { return publishStateChangesIfNeeded; },
  get handleSessionInteractionHttpRequest() { return handleSessionInteractionHttpRequest; },
  get userMessageCommandSource() { return userMessageCommandSource; },
  get chatResourceService() { return chatResourceService; },
  get requireSessionReference() { return requireSessionReference; },
  get interruptUnifiedSession() { return interruptUnifiedSession; },
  get respondUnifiedSessionApproval() { return respondUnifiedSessionApproval; },
  get respondUnifiedSessionUserInput() { return respondUnifiedSessionUserInput; },
  get handleSessionConfigurationHttpRequest() { return handleSessionConfigurationHttpRequest; },
  get normalizeCodexSandbox() { return normalizeCodexSandbox; },
  get normalizeCodexApprovalPolicy() { return normalizeCodexApprovalPolicy; },
  get handleChoiceParserTestHttpRequest() { return handleChoiceParserTestHttpRequest; },
  get parseChoiceStageWithConfiguredParser() { return parseChoiceStageWithConfiguredParser; },
  get handleProviderSetupHttpRequest() { return handleProviderSetupHttpRequest; },
  get firstRunSetup() { return firstRunSetup; },
  get handleProjectWorkspaceHttpRequest() { return handleProjectWorkspaceHttpRequest; },
  get projectApplicationService() { return projectApplicationService; },
  get projectWorktreeIntegrationService() { return projectWorktreeIntegrationService; },
  get worktreeIntegrationJobService() { return worktreeIntegrationJobService; },
  get handleSessionCollectionHttpRequest() { return handleSessionCollectionHttpRequest; },
  get sessions() { return sessions; },
  get listGatewaySessionPage() { return listGatewaySessionPage; },
  get requestedProviderId() { return requestedProviderId; },
  get sessionForkService() { return sessionForkService; },
  get sessionTitleErrorPayload() { return sessionTitleErrorPayload; },
  get handleSessionOrganizationHttpRequest() { return handleSessionOrganizationHttpRequest; },
  get normalizeSessionId() { return normalizeSessionId; },
  get archiveStoredSession() { return archiveStoredSession; },
  get sessionRuntimeReleaseService() { return sessionRuntimeReleaseService; },
  get upsertManagedCodexSession() { return upsertManagedCodexSession; },
  get handleSessionRecoveryHttpRequest() { return handleSessionRecoveryHttpRequest; },
  get sessionRecoveryCoordinator() { return sessionRecoveryCoordinator; },
  get handleSessionGitHttpRequest() { return handleSessionGitHttpRequest; },
  get prepareGitHubPush() { return prepareGitHubPush; },
  get generateGitHubPushCommitMessage() { return generateGitHubPushCommitMessage; },
  get confirmGitHubPush() { return confirmGitHubPush; },
  get projectWorktreeStatus() { return projectWorktreeStatus; },
  get setWorktreeAutoFollow() { return (id, input) => worktreeAutoFollowService.set(id, input); },
  get mergeProjectWorktree() { return mergeProjectWorktree; },
  get prepareProjectWorktreeCommit() { return prepareProjectWorktreeCommit; },
  get generateProjectWorktreeCommitMessage() { return generateProjectWorktreeCommitMessage; },
  get commitProjectWorktree() { return commitProjectWorktree; },
  get completeProjectWorktree() { return completeProjectWorktree; },
  get operateProjectWorktree() { return operateProjectWorktree; },
  get restartProjectWorktree() { return restartProjectWorktree; },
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
  get handleSessionWorkspaceHttpRequest() { return handleSessionWorkspaceHttpRequest; },
  get ensureLogicalRouteForProviderSession() { return ensureLogicalRouteForProviderSession; },
  get createGitWorkspaceSnapshot() { return createGitWorkspaceSnapshot; },
  get reconcileMovedWorkspaceRoutes() { return reconcileMovedWorkspaceRoutes; },
  get sessionWorkspaceRecoveryStatus() { return sessionWorkspaceRecoveryStatus; },
  get switchSessionWorkspace() { return switchSessionWorkspace; },
  get recoverableAgentWorkDir() { return recoverableAgentWorkDir; },
  get ensureAgentWorkDir() { return ensureAgentWorkDir; },
  get switchSessionProvider() { return switchSessionProvider; },
  get decorateSessionForClient() { return decorateSessionForClient; },
  get handleSessionTurnHttpRequest() { return handleSessionTurnHttpRequest; },
  get handleStateSyncHttpRequest() { return handleStateSyncHttpRequest; },
  get eventLog() { return eventLog; },
  get sseClients() { return sseClients; },
  get stateSyncService() { return stateSyncService; },
  get stateSyncClients() { return stateSyncClients; },
  get sessionStateDiagnostics() { return sessionStateDiagnostics; },
  get writeStateSyncFrame() { return writeStateSyncFrame; },
});

function route(request, response) {
  return routeBackendHttpRequest(request, response, backendHttpPorts);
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
await store.resolveDataPath();
const developmentFixtureMarker = join(store.layout.stateDirectory, "development-fixtures-v1.json");
const shouldSeedDevelopmentFixtures = environmentName === "development"
  && !developmentPreview
  && process.env.CORPTIE_DEVELOPMENT_FIXTURES === "1"
  && !pathExists(developmentFixtureMarker);
const backendDataRootOwnership = await BackendDataRootOwnership.acquire({
  stateDirectory: store.layout.stateDirectory,
  environment: environmentName,
  port
});
await migrateStoreOffMainThread({
  dbPath: store.dbPath,
  configPath: store.configPath,
  dataRoot: store.dataRoot
});
await store.initialize({ resolveDataPath: false, performMigrations: false });
await domainStore.initialize({ dbPath: store.dbPath, configPath: store.configPath, dataRoot: store.dataRoot, config: store.config });
await domainStore.initializeReliableMessageSchema();
domainStore.setStateDirtyListener(scheduleStateSyncPublish);
domainStore.setTimelineDirtyListener(scheduleTimelineChangePublish);
if (!developmentPreview) await repairDuplicateCoordinationSummaries(store);
// Resource registration is independent of desktop dependencies and never starts
// an input service. Read-only Development snapshots retain their existing data.
if (!developmentPreview && process.platform === "darwin") {
  const builtin = builtinComputerUseConfig(store.dataDir);
  await mkdir(builtin.cwd, { recursive: true, mode: 0o700 });
  mcpRegistryService.ensureBuiltinComputerUse(builtin);
}
// Installed Skills are loaded through the Session-authorized gateway. Remove
// historical registry mirrors from native scanners, leaving other runtime skills intact.
for (const skill of store.listRegistrySkills()) {
  if (!/^skill:[a-zA-Z0-9-]+$/.test(skill.skillId)) continue;
  for (const root of [corptieCodexRuntimePaths.skillsDir, join(corptieClaudeRuntimePaths.pluginPath, "skills")]) {
    await rm(join(root, skill.skillId), { recursive: true, force: true });
  }
}

if (!developmentPreview) skillRegistryService.reconcileInterruptedInstallations();
detailServiceFor(store, detailMigration);
await providerRuntimeSettings.initialize();
await firstRunSetup.initialize();
await codexEnvironmentRegistry.initialize();
await codexAccounts.initialize();
if (firstRunSetup.state.defaultProviderId) {
  agentProviderRegistry.defaultProviderId = firstRunSetup.state.defaultProviderId;
  backgroundAgentService.defaultProviderId = firstRunSetup.state.defaultProviderId;
  workChatOperationService.defaultProviderId = firstRunSetup.state.defaultProviderId;
  sessionCollaborationService.defaultProviderId = firstRunSetup.state.defaultProviderId;
}
await seedDevelopmentFixtures({
  store, skillRegistryService,
  bundledCollaborationSkillPath, now, marker: developmentFixtureMarker,
  enabled: shouldSeedDevelopmentFixtures
});
detailServiceFor(store, detailMigration).coordinationState = id => sessionApplicationService.coordinationTurns.state(requireSessionReference(id));
detailServiceFor(store, detailMigration).configureBusinessPorts(createDetailBusinessReadPorts({
  store, references: sessionContextReferenceService, artifacts: artifactService,
  schedules: scheduledSessionTaskService, observability: turnObservability,
  providerRegistry: agentProviderRegistry, verificationBudgetService,
  readWorktree: id => projectWorktreeStatusReader.worktreeDetail(id)
}));
detailActionService = createLocalDetailBusinessActionService({ commandAPI: new ClientSessionAPI({ store, messageStore: domainStore }), workService, store,
  documentService: detailServiceFor(store, detailMigration),
  resolveSession: requireSessionReference, references: sessionContextReferenceService,
  artifacts: artifactService, schedules: scheduledSessionTaskService, observability: turnObservability, verificationBudgetService });
detailServiceFor(store, detailMigration).configureBusinessActionRegistry(detailActionService.registry);

await initializeBackendStoreReadiness({
  store, benchmarkControlPlane, runIsolationCoordinator, runIsolationDataRoot,
  developmentPreview, dataRootMigrationCoordinator, turnObservability,
  artifactService, cleanupArtifactCommitHook: cleanupRepositoryArtifactCommitHook, chatResourceService,
  collaborationCore, controlPlaneSnapshot, readControlPlaneEntity,
  runtimeActivity, scheduleStateSyncPublish, scheduleTimelineChangePublish,
  activateStoredBackendLogging,
  onStateSyncReady: (service) => { stateSyncService = service; },
  onResetForecastMonitorReady: (monitor) => { codexResetForecastMonitor = monitor; }
});
const { storedSessions: storedSessionsAtStartup, knownActiveWorktrees } = loadStartupSessionInventory(store, normalizeSessionId);
await activateStartupSessions({
  store, storedSessionsAtStartup, developmentPreview, environmentName,
  corptieCodexRuntimePaths: { ...corptieCodexRuntimePaths, codexHome: codexEnvironmentRegistry.current.home },
  corptieClaudeRuntimePaths,
  ensureAgentWorkDir, ensureCollaborationAgentForSession,
  publishProviderEventOutbox, workspaceContinuationCoordinator,
  providerEventPublisher, feishuGateway, taskSummaryService,
  configureChoiceParserRuntime, seedSessions, runtimeActivity,
  enableMockSessions: process.env.CORPTIE_ENABLE_MOCK_SESSIONS === "1"
});

async function replayPendingProductEvents() {
  // Replay bounded committed pages. Never issue the original business command.
  for (;;) {
    const result = await getProductEventPublisher().replayPending({ limit: 100 });
    if (!result.hasMore) break;
    await new Promise(resolve => setImmediate(resolve));
  }
}

function startBackendRuntime() {
  console.log(`Corptie backend (${environmentName}) Store ready on http://127.0.0.1:${port}`);
  if (developmentPreview) {
    console.log("[development-preview] read-only browsing; recovery, providers, schedules and integrations disabled");
    return;
  }
  channelMailbox.recoverInterruptedBatches();
  sessionMailbox.importQueuedAutomations();
  executionChecklistService.retireLegacyContinuations();
  if (!developmentPreview) verificationBudgetService.recover();
  coordinationRequestService.recover();
  checklistContinuationService.recover();
  void coordinationDecisionService.recoverLegacy().catch(error=>console.warn('[legacy-decisions]',error.code??error.message));
  for (const task of store.selectAll("SELECT current_session_id FROM tasks WHERE coordination_enabled=1 AND archived=0 AND current_session_id IS NOT NULL")) {
    const main = store.getLogicalSessionByLegacySessionId(task.current_session_id);
    if (main) coordinationRequestService.migrateQueued(main.logicalSessionId);
  }
  trackStartupMaintenance(replayPendingProductEvents());
  restoreTurnExecutionProbes();
  memoryExtractionScheduler.start();
  taskSummaryService.start();
  worktreeAutoFollowService.start();
  startClientDeviceGateway({
    verificationBudgetService,executionChecklistService,
    sessionAbilityPreferences,
    workInitializationService,
    detailActionService, detailWritesAllowed: detailMigration.detailWritesAllowed,
    sessionPreparations: sessionBindingReadinessProbe.preparations,
    store, messageStore: domainStore, environmentName, developmentPreview, worktreeIntegrationJobService, projectApplicationService,
    emitEvent, readSessionTimelineWindow, getTimelineReadPool, requireSessionReference,
    sessionContextReferenceService, artifactService, scheduledSessionTaskService,
    turnObservability, agentProviderRegistry, switchSessionProvider, workService,
    inspectTaskWorktree, reclaimTaskWorktree, sendUnifiedSessionMessage,
    readSessionWorktree: id => projectWorktreeStatusReader.worktreeDetail(id),
    setWorktreeAutoFollow: (id, input) => worktreeAutoFollowService.set(id, input),
    admitReliableMessage: sessionMessageOperation.admitReliableMessage,
    interruptUnifiedSession, cancelQueuedUserMessage, deleteUserMessage, respondUnifiedSessionApproval, respondUnifiedSessionUserInput,
    resolveCollaborationConfirmation, resolveSessionChannelRequest,
    publishStateChangesIfNeeded, workDiscussionService, sessionApplicationService,
    workSessionStartApplicationService, chatResourceService, launchAgentSession, decorateSessionForClient,
    readSessionUsage, setTaskArchivedForEntityRoutes, restartTaskForEntityRoutes,
    taskDeletionService, clearWorkAvatarFile, sessionBindingRepository, createTaskAndSession,
    getClientDeviceGateway: () => clientDeviceGateway,
    onReady: gateway => { clientDeviceGateway = gateway; }
  });
  scheduleBackendStartupMaintenance({
    store, taskDeletionService, trackStartupMaintenance, runProviderStartupMaintenance,
    knownActiveWorktrees, worktreeIntegrationJobService, reconcileEntityTasksAtStartup,
    reconcileWorkChatsAtStartup, scheduledSessionTaskService, runtimeActivity,
    tickAgentWorkQueue, emitEvent, artifactService, feishuGateway,
    skillRegistryService, legacySessionHistoryRepairService, childTaskDeliveryService, taskCoordinationService
  });
}

const {
  resumeSessionRecoveryAttemptsAtStartup, deleteHistoricalUnusableTaskSessionsAtStartup,
  recoverPendingWorkspaceTransitions
} = createStartupRecoveryOperations({
  store, sessionApplicationService, sessionRecoveryCoordinator,
  sessionBindingRepository, sessionProviderSwitchCoordinator,
  workspaceTransitionRuntimeForLogicalSession
});
const { runProviderStartupMaintenance } = createProviderStartupMaintenance({
  resumeSessionPreparationsAtStartup: () => sessionBindingReadinessProbe.preparations.resumeAtStartup(),
  workSessionStartupCoordinator, projectToolsetInitializer,
  environmentName, bundledAgentMemoryPath, bundledCollaborationSkillPath,
  bundledProjectToolsetReferencePath, collaborationMcpServerPath,
  codexRuntime, openClackyManager, emptyCodexBindingPreflight,
  toolBootstrapBindingPreflight, setProviderRuntimeReadiness,
  collaborationCore, store, codexResetForecastMonitor,
  resumeSessionRecoveryAttemptsAtStartup, deleteHistoricalUnusableTaskSessionsAtStartup,
  recoverPendingWorkspaceTransitions, reconcileMovedWorkspaceRoutes, sessionRuntimeReleaseService
});

// Keep message admission closed until the single recovery transaction commits.
// Otherwise the startup sweep could fail a new message accepted while the
// Worker was reconciling old work. The transport/health loop remains live.
let startupExecutionRecovered = developmentPreview;
if (!developmentPreview) {
  try {
    const reconciled = await reconcileStartupQueue(store, registerRuntimeQueuedWork);
    startupExecutionRecovered = true;
    if (Object.values(reconciled).some(count => count > 0)) {
      console.warn(`[startup-interruption-reconcile] ${JSON.stringify(reconciled)}`);
    }
  } catch (error) {
    console.error(`[startup-interruption-reconcile] readiness blocked code=${error?.code ?? "STARTUP_RECOVERY_FAILED"} error=${error?.message ?? error}`);
    emitEvent("BackendStartupRecoveryFailed", {
      code: error?.code ?? "STARTUP_RECOVERY_FAILED", error: error?.message ?? String(error)
    }, { recordSessionEvent: false });
  }
}
if (startupExecutionRecovered) {
  backendStoreReady = true;
  emitEvent("BackendStoreReady", { ready: true, time: now() }, { recordSessionEvent: false });
  startBackendRuntime();
}



const shutdownBackend = createBackendShutdown({
  backgroundAgentService, memoryExtractionScheduler, memoryTopicService, getClientDeviceGateway: () => clientDeviceGateway,
  taskSummaryService, turnObservability, runtimeActivity, mcpCleanupInterval, turnExecutionProbe, mcpRegistryService,
  stateSyncPublisher, scheduledSessionTaskService,
  getResetForecastMonitor: () => codexResetForecastMonitor,
  openClackyManager, feishuGateway, codexRuntime, skillMcpGateway,
  runIsolationCoordinator, projectCodeFreshnessMonitor,
  closeProjectDatabaseWorkers: () => projectCodeProduction.closeDatabaseWorkers(),
  closeTimelineReadPool: closeInteractiveReadPools, store, domainStore, dataRootMigrationCoordinator,
  backendDataRootOwnership
});

function shutdown() {
  worktreeAutoFollowService?.stop();
  return skillMcpGateway.close().finally(() => codexAccounts.close()).finally(() => shutdownBackend());
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

function activateStoredBackendLogging() {
  const configuredDirectory = store.logDirectory();
  const options = { mirrorToOriginalConsole: environmentName === "development" };
  configureBackendLogging(configuredDirectory, options);
}

function normalizeEnvironment(value = "") {
  const normalized = String(value || "").toLowerCase();
  return normalized === "dev" || normalized === "development" ? "development" : "production";
}
