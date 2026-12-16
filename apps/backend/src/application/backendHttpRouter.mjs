import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";
import { desktopUserIdentity, handleDesktopChatCreation } from "./desktopChatCreationHttp.mjs";
import { DESKTOP_TASK_CREATOR } from "../contracts/projectSessionStartCommand.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { handleExecutionChecklistHttp } from "./executionChecklistHttpApi.mjs";
import { handleVerificationBudgetHttp } from "./verificationBudgetHttpApi.mjs";
import { handleSessionAbilityHttp } from "./sessionAbilityHttpApi.mjs";
import { handleSessionMailboxHttp } from "./sessionMailboxHttpApi.mjs";
import { handleDesktopDetail, handleDesktopDetailSync } from "./detailDocumentService.mjs";
import { handleDetailActionHttp } from "./detailActionHttpAdapter.mjs";

export async function routeBackendHttpRequest(request, response, ports) {
  const {
    clientDeviceGateway, sendJson, developmentPreview, clientCapabilities, backendStoreReady,
    executionChecklistService, verificationBudgetService, store, sessionMailbox, detailActionService, detailWritesAllowed = false, taskCollaborationEdges, foundationModelSettings, rejectDevelopmentPreviewWrite, handleFoundationModelUpdateHttpRequest,
    agentProviderRegistry, backgroundAgentService, taskSummaryService, memoryExtractionScheduler, readJson, rejectUnavailableStoreRequest,
    dataRootMigrationCoordinator, handleSceneHttpRequest, sceneService, handleBackendRestartHttpRequest, shutdown,
    handlePlatformConfirmationHttpRequest, platformConfirmationService, errorStatus, handleSessionToolHttpRequest, collaborationCore,
    toolHostService, handleCollaborationRoutes, handleArtifactHttpRequest, artifactService,
    handleBenchmarkHttpRequest, benchmarkControlPlane, handleCodeTaskObservabilityHttpRequest, turnObservability, handleSshWorkspaceHttpRequest,
    getSshWorkspaceServices, handleMcpRegistryHttpRequest, mcpRegistryService, mcpSessionAvailabilityService, sessionAbilityPreferences, computerUsePreset, emitEvent,
    handleEntityRoutes, handleDshHttpRequest, sessionApplicationService, listGatewaySessions, readStoredSessionConversation,
    readStoredSessionTimeline, now, createSessionThroughApplication, publishDshPromptStart, sendUnifiedSessionMessage,
    publishDshPromptFailure, handleBackendHealthHttpRequest, projectCodeIndexStore, projectCodeRunIsolationPort, projectCodeApplicationService,
    projectCodeFreshnessMonitor, handleSettingsReadHttpRequest, handleProviderModelsHttpRequest, unifiedErrorStatus, handleSettingsUpdateHttpRequest,
    codexRuntime, handleFeishuHttpRequest, feishuGateway, handleSessionTimelineHttpRequest,
    getStoredSessionSnapshot, getTimelineReadPool, readSessionUsage, quotaMonitor, readSessionHistory, readSessionTimelineWindow,
    publishStateChangesIfNeeded, handleSessionInteractionHttpRequest, userMessageCommandSource, chatResourceService, requireSessionReference, readSessionMessageReceipt,
    interruptUnifiedSession, cancelQueuedUserMessage, deleteUserMessage, withdrawUserMessage, respondUnifiedSessionApproval, respondUnifiedSessionUserInput, handleSessionConfigurationHttpRequest, normalizeCodexSandbox,
    normalizeCodexApprovalPolicy, handleChoiceParserTestHttpRequest, parseChoiceStageWithConfiguredParser, handleProviderSetupHttpRequest, firstRunSetup,
    handleRepositoryWorkspaceHttpRequest, repositoryApplicationService, repositoryWorktreeIntegrationService, worktreeIntegrationJobService, handleSessionCollectionHttpRequest,
    sessions, listGatewaySessionPage, requestedProviderId, sessionForkService, sessionTitleErrorPayload,
    handleSessionOrganizationHttpRequest, normalizeSessionId, archiveStoredSession, sessionRuntimeReleaseService, upsertManagedCodexSession,
    handleSessionRecoveryHttpRequest, sessionRecoveryCoordinator,     handleSessionGitHttpRequest, prepareGitHubPush, generateGitHubPushCommitMessage,
    confirmGitHubPush, repositoryWorktreeStatus, setWorktreeAutoFollow, mergeRepositoryWorktree, prepareRepositoryWorktreeCommit, generateRepositoryWorktreeCommitMessage,
    commitRepositoryWorktree, completeRepositoryWorktree, operateRepositoryWorktree, restartRepositoryWorktree, readUnresolvedGitEffects, resolveGitEffect, handleSessionToolsetHttpRequest,
    projectToolsetStatus, projectWorkingDirectoryForSession, projectToolsetAuthenticatedSession, projectToolsetInitializer, projectToolsets,
    projectToolsetRunIsolationOptions, handleSessionMutationHttpRequest, sessionDeletionPlan, reserveSessionTitle, deleteSessionWithOptionalMerge,
    mergeSessionWorktreeBeforeDeletion, gitWorkspaces, handleSessionExecutionHttpRequest, sessionBindingReadinessProbe, handleSessionWorkspaceHttpRequest,
    ensureLogicalRouteForProviderSession, reconcileMovedWorkspaceRoutes, sessionWorkspaceRecoveryStatus, switchSessionWorkspace,
    recoverableAgentWorkDir, ensureAgentWorkDir, switchSessionProvider, decorateSessionForClient, handleSessionTurnHttpRequest,
    handleStateSyncHttpRequest, eventLog, sseClients, stateSyncService, stateSyncClients, attachLiveState,
    sessionStateDiagnostics, writeStateSyncFrame
  } = ports;
  const url = new URL(request.url, `http://${request.headers.host}`);
  // Device requests share the same check with the TLS listener in handle().
  if (ports.maintenance && !url.pathname.startsWith("/client/") &&
      !ports.maintenance.admit(request, response)) {
    return sendJson(response, 503, { code: "BACKEND_MAINTENANCE", retryable: true });
  }
  if (url.pathname.startsWith("/internal/client-devices")) {
    if (!clientDeviceGateway && request.method === "GET" && url.pathname === "/internal/client-devices"
        && !request.headers.origin) sendJson(response, 200, {
      state: developmentPreview ? "preview" : "initializing", devices: [], pending: []
    });
    else if (!clientDeviceGateway) sendJson(response, 503, { code: "REMOTE_ACCESS_DISABLED" });
    else void clientDeviceGateway.handleAdmin(request, response);
    return;
  }
  if (url.pathname.startsWith("/client/")) {
    if (!clientDeviceGateway) sendJson(response, 503, { code: "REMOTE_ACCESS_DISABLED" });
    else void clientDeviceGateway.handle(request, response);
    return;
  }
  if (request.method === "GET" && url.pathname === "/client-capabilities") {
    sendJson(response, 200, clientCapabilities());
    return;
  }
  if (request.method === "GET" && url.pathname === "/collaboration/task-edges") {
    if (!backendStoreReady || (ports.dataLocation ?? store).migrationInProgress) {
      sendJson(response, 503, { error: "Store unavailable" });
    } else {
      sendJson(response, 200, { edges: await ports.readTaskCollaborationEdges() });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/settings/foundation-model") {
    sendJson(response, 200, foundationModelSettings.publicValue());
    return;
  }
  if (rejectDevelopmentPreviewWrite({ request, response, url, developmentPreview, sendJson })) return;

  if (handleFoundationModelUpdateHttpRequest({
    request, response, url, backendStoreReady, store: ports.dataLocation ?? store, foundationModelSettings,
    agentProviderRegistry, backgroundAgentService, taskSummaryService, memoryExtractionScheduler, readJson, sendJson
  })) return;
  if (rejectUnavailableStoreRequest({
    request, response, url, backendStoreReady, historyReadable: ports.historyReadable, stateReadable: ports.stateReadable,
    store: ports.dataLocation ?? store, dataRootMigrationCoordinator, sendJson
  })) return;

  if (handleDesktopChatCreation({ request, response, url, api: clientDeviceGateway?.sessionAPI, store, readJson, sendJson })) return;

  if (executionChecklistService && handleExecutionChecklistHttp({ request, response, url, service: executionChecklistService, sendJson, readJson, preview: developmentPreview })) return;
  if (verificationBudgetService && handleVerificationBudgetHttp({ request, response, url, service: verificationBudgetService, sendJson, readJson, preview: developmentPreview })) return;

  if (sessionMailbox && handleSessionMailboxHttp({ request, response, url, service: sessionMailbox, sendJson, readJson, preview: developmentPreview })) return;

  if (handleDesktopDetailSync({ request, response, url, store, sendJson }) ||
      handleDesktopDetail({ request, response, url, store, sendJson })) return;
  if (detailActionService && handleDetailActionHttp({ request, response, url, service: detailActionService, sendJson,
    writesAllowed: detailWritesAllowed === true && !developmentPreview, authenticate: () => {
      if (request.headers.origin || hasSessionRequestHeaders(request)
        || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)) {
        throw Object.assign(new Error("LOCAL_USER_REQUIRED"), { code: "LOCAL_USER_REQUIRED", status: 403 });
      }
      return { kind: "local_user", principalId: "local-user" };
    } })) return;

  if (request.method === "GET" && url.pathname === "/search") {
    const failed = error => {
      logError("search.http", error, { stage: "query" });
      return sendJson(response, error.statusCode ?? 500, { code: error.code ?? "SEARCH_FAILED", error: error.statusCode === 400 ? error.message : "Search unavailable." });
    };
    try { void getTimelineReadPool().readUnifiedSearch({ query: url.searchParams.toString() })
      .then(result => sendJson(response, 200, result)).catch(failed); }
    catch (error) { failed(error); }
    return;
  }

  if (handleSceneHttpRequest({ request, response, url, service: sceneService })) return;

  const taskSummaryRefreshMatch = url.pathname.match(/^\/tasks\/([^/]+)\/summary-refresh$/);
  if (taskSummaryRefreshMatch && request.method === "POST") {
    const accepted = await taskSummaryService.request(decodeURIComponent(taskSummaryRefreshMatch[1]));
    sendJson(response, accepted ? 202 : 409, { accepted,
      ...(accepted ? {} : { code: "TASK_SUMMARY_UNAVAILABLE", error: "此 Task 当前无法生成摘要。" }) });
    return;
  }

  if (handleBackendRestartHttpRequest({ request, response, url, dataRootMigrationCoordinator, shutdown, sendJson })) return;

  if (handlePlatformConfirmationHttpRequest({ request, response, url, platformConfirmationService, readJson, sendJson, errorStatus })) return;

  if (handleSessionToolHttpRequest({
    request, response, url, toolHostService, readJson, sendJson, errorStatus
  })) return;

  if (handleCollaborationRoutes({ request, response, url })) return;

  if (handleArtifactHttpRequest({ request, response, url, service: artifactService, writesAllowed: !developmentPreview })) {
    return;
  }
  if (handleBenchmarkHttpRequest({ request, response, url, controlPlane: benchmarkControlPlane })) {
    return;
  }

  if (await handleCodeTaskObservabilityHttpRequest({ request, response, url, service: turnObservability })) {
    return;
  }

  if (url.pathname.startsWith("/ssh/")) {
    handleSshWorkspaceHttpRequest({
      request, response, url,
      ...getSshWorkspaceServices()
    }).catch((error) => {
      logError("ssh.http", error, { stage: "configuration" });
      if (!response.headersSent) sendJson(response, 500, { error: "SSH configuration operation failed." });
    });
    return;
  }

  if (/^\/sessions\/[^/]+\/abilities$/.test(url.pathname)) {
    void handleSessionAbilityHttp({ request, response, url, service: sessionAbilityPreferences, readJson, sendJson,
      writesAllowed: !developmentPreview,
      onChanged: (sessionId, receipt) => emitEvent("SessionAbilitiesChanged", { sessionId, receipt }, { sessionId }) });
    return;
  }

  if (url.pathname === "/mcp-servers" || url.pathname.startsWith("/mcp-servers/")
    || url.pathname === "/mcp-availability"
    || /^\/agents\/[^/]+\/mcp-servers(?:\/[^/]+)?$/.test(url.pathname)
    || /^\/sessions\/[^/]+\/mcp-availability$/.test(url.pathname)) {
    handleMcpRegistryHttpRequest({ request, response, url, service: mcpRegistryService, computerUsePreset,
      availabilityService: mcpSessionAvailabilityService,
      onChanged: (type, payload) => emitEvent(type, payload) }).catch((error) => {
      if (!response.headersSent) sendJson(response, 500, { code: "MCP_MANAGEMENT_FAILED", error: error.message });
    });
    return;
  }

  if (handleEntityRoutes({ request, response, url })) return;

  if (handleDshHttpRequest({
    request, response, url, sessionApplicationService, store: ports.dshDatabase, listGatewaySessions,
    sendJson, readJson, readStoredSessionConversation, readStoredSessionTimeline, now,
    createSession: (input, dshContext = {}) => createSessionThroughApplication(
      "codex-app-server",
      input,
      { source: "dsh", ...dshContext }
    ),
    sendSessionMessage: async (sessionId, text) => {
      await publishDshPromptStart(sessionId, text);
      try {
        return await sendUnifiedSessionMessage(sessionId, text, { type: "dsh" });
      } catch (error) {
        publishDshPromptFailure(sessionId, error?.message ?? "Send failed");
        throw error;
      }
    }
  })) return;

  if (handleBackendHealthHttpRequest({
    deviceGatewayReady: Boolean(clientDeviceGateway), upgradeMaintenance: ports.maintenance?.active,
    request, response, url, developmentPreview, now, backendStoreReady, historyReadable: ports.historyReadable, stateReadable: ports.stateReadable, store: ports.dataLocation ?? store,
    databaseSchemaVersion: ports.databaseSchemaVersion, schemaUpgradeId: ports.schemaUpgradeId,
    schemaMigration: ports.schemaMigration,
    dataRootMigrationCoordinator, projectCodeIndexStore, projectCodeRunIsolationPort,
    projectCodeApplicationService, projectCodeFreshnessMonitor, sendJson
  })) return;

  if (handleSettingsReadHttpRequest({
    request, response, url, store: ports.storeSettings ?? store, developmentPreview, dataRootMigrationCoordinator, sendJson,
    agentProviderRegistry, sessionApplicationService, readJson
  })) return;

  if (handleProviderModelsHttpRequest({
    request, response, url, sessionApplicationService, sendJson, unifiedErrorStatus
  })) return;

  if (handleSettingsUpdateHttpRequest({
    request, response, url, store: ports.storeSettings ?? store, dataRootMigrationCoordinator,
    agentProviderRegistry, sessionApplicationService, developmentPreview,
    readJson, sendJson, errorStatus,
    onSettingsSaved: async (before, settings) => {
      // Preserve the existing adapter-specific configuration invalidation at composition.
      const codexBackendChanged = JSON.stringify(before.codexBackend) !== JSON.stringify(settings.codexBackend);
      const codexProxyChanged = JSON.stringify(before.agentProxy?.codex) !== JSON.stringify(settings.agentProxy?.codex);
      if (codexBackendChanged || codexProxyChanged) {
        await codexRuntime.close();
      }
    }
  })) return;

  if (await handleFeishuHttpRequest({
    request, response, url, feishuGateway, store,
    readJson, sendJson, emitEvent, unifiedErrorStatus
  })) return;

  if (handleSessionTimelineHttpRequest({
    request, response, url, store, sessionApplicationService,
    getStoredSessionSnapshot, getTimelineReadPool, readSessionUsage, quotaMonitor,
    readSessionHistory, readSessionTimelineWindow, publishStateChangesIfNeeded,
    readJson, sendJson, unifiedErrorStatus
  })) return;

  if (handleSessionInteractionHttpRequest({
    request, response, url, readSessionMessageReceipt, sendUnifiedSessionMessage, userMessageCommandSource,
    chatResourceService, requireSessionReference, interruptUnifiedSession, cancelQueuedUserMessage, deleteUserMessage, withdrawUserMessage,
    respondUnifiedSessionApproval, respondUnifiedSessionUserInput,
    readJson, sendJson, unifiedErrorStatus
  })) return;

  if (handleSessionConfigurationHttpRequest({
    request, response, url, sessionApplicationService, requireSessionReference,
    normalizeSandbox: normalizeCodexSandbox,
    normalizeApprovalPolicy: normalizeCodexApprovalPolicy,
    emitEvent, readJson, sendJson, unifiedErrorStatus
  })) return;

  if (handleChoiceParserTestHttpRequest({
    request, response, url, store: ports.storeSettings ?? store,
    parseChoiceStageWithConfiguredParser, readJson, sendJson
  })) return;

  if (handleProviderSetupHttpRequest({
    request, response, url, agentProviderRegistry, firstRunSetup, readJson, sendJson, errorStatus, store: ports.storeSettings ?? store
  })) return;

  if (handleRepositoryWorkspaceHttpRequest({
    request, response, url, repositoryApplicationService, developmentPreview,
    repositoryWorktreeIntegrationService, worktreeIntegrationJobService,
    readJson, sendJson, emitEvent, errorStatus, unifiedErrorStatus
  })) return;

  if (handleSessionCollectionHttpRequest({
    request, response, url, sessions, store, agentProviderRegistry,
    listGatewaySessionPage, requestedProviderId, createSessionThroughApplication,
    sessionForkService, readJson, sendJson, errorStatus, unifiedErrorStatus, sessionTitleErrorPayload
  })) return;

  if (handleSessionOwnershipHttpRequest({ request, response, url, store, readJson, sendJson })) return;

  if (handleSessionOrganizationHttpRequest({
    request, response, url, store, normalizeSessionId, listGatewaySessions,
    readJson, sendJson, emitEvent, errorStatus, unifiedErrorStatus,
    archiveSession: (sessionId, archived) => archiveStoredSession(sessionId, archived, {
      store, sessionRuntimeReleaseService, normalizeSessionId,
      // Retains legacy projection restoration until the old archive path is retired.
      legacyArchiveFor: (id) => id.startsWith("codex:") ? { upsert: upsertManagedCodexSession } : null
    })
  })) return;

  if (handleSessionRecoveryHttpRequest({
    request, response, url, store, requireSessionReference, sessionRecoveryCoordinator,
    readJson, sendJson, errorStatus
  })) return;

  if (handleSessionGitHttpRequest({
    request, response, url, requireSessionReference, prepareGitHubPush, generateGitHubPushCommitMessage,
    confirmGitHubPush, repositoryWorktreeStatus, setWorktreeAutoFollow, mergeRepositoryWorktree, prepareRepositoryWorktreeCommit,
    generateRepositoryWorktreeCommitMessage, commitRepositoryWorktree, completeRepositoryWorktree,
    operateRepositoryWorktree, restartRepositoryWorktree, readUnresolvedGitEffects, resolveGitEffect,
    readJson, sendJson, errorStatus
  })) return;
  if (handleSessionToolsetHttpRequest({
    request, response, url, projectToolsetStatus, projectWorkingDirectoryForSession,
    projectToolsetAuthenticatedSession, projectToolsetInitializer, projectToolsets,
    projectToolsetRunIsolationOptions, readJson, sendJson, errorStatus, emitEvent
  })) return;
  if (handleSessionMutationHttpRequest({
    request, response, url, sessionDeletionPlan, sessionApplicationService,
    reserveSessionTitle, emitEvent, readJson, sendJson,
    errorStatus, unifiedErrorStatus, sessionTitleErrorPayload,
    deleteSession: (sessionId, options) => deleteSessionWithOptionalMerge(sessionId, options, {
      sessionApplicationService, sessionDeletionPlan, mergeSessionWorktreeBeforeDeletion,
      store, gitWorkspaces,
      deleteFailedStartupSession: id => {
        desktopUserIdentity(request);
        return ports.taskDeletionService.deleteFailedStartupSession(id, { type: "user", id: DESKTOP_TASK_CREATOR });
      },
      // Legacy merge-before-delete is still restricted by the existing deletion planner.
      // Keep this compatibility policy out of the provider-neutral deletion operation.
      supportsMergeBeforeDeletion: (reference) => reference.providerId === "codex-app-server"
    })
  })) return;

  if (handleSessionExecutionHttpRequest({
    request, response, url, sessionApplicationService, sessionBindingReadinessProbe,
    sendJson, unifiedErrorStatus
  })) return;

  if (handleSessionWorkspaceHttpRequest({
    request, response, url, store, sessionApplicationService, requireSessionReference,
    ensureLogicalRouteForProviderSession, reconcileMovedWorkspaceRoutes,
    sessionWorkspaceRecoveryStatus, switchSessionWorkspace, recoverableAgentWorkDir, ensureAgentWorkDir,
    gitWorkspaces, switchSessionProvider, decorateSessionForClient,
    readJson, sendJson, emitEvent, errorStatus, unifiedErrorStatus
  })) return;

  if (handleSessionTurnHttpRequest({ request, response, url, sessionApplicationService, readJson, sendJson, errorStatus, unifiedErrorStatus })) return;

  if (handleStateSyncHttpRequest({
    request, response, url, store, eventLog, sseClients, stateSyncService,
    stateSyncClients, attachLiveState, sessionStateDiagnostics, writeStateSyncFrame, sendJson
  })) return;

  const cancelMatch = url.pathname.match(/^\/tasks\/([^/]+)\/cancel$/);
  if (request.method === "POST" && cancelMatch) {
    const taskId = decodeURIComponent(cancelMatch[1]);
    if (taskId.startsWith("codex:")) {
      interruptUnifiedSession(taskId, { type: "legacy-task-api" })
        .then((session) => sendJson(response, 200, { session }))
        .catch((error) => sendJson(response, unifiedErrorStatus(error), {
          error: error.message,
          code: error.code ?? null
        }));
      return;
    }

    const session = sessions.get(taskId);
    if (!session) {
      sendJson(response, 404, { error: "Task not found" });
      return;
    }

    session.status = "cancelled";
    session.summary = "Cancelled by user.";
    session.updatedAt = now();
    emitEvent("TaskCancelled", { session });
    sendJson(response, 200, { session });
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}
import { handleSessionOwnershipHttpRequest } from './sessionOwnershipHttpApi.mjs';
