import { AsyncLocalStorage } from "node:async_hooks";
import { storeDomainOperationInventory } from "./storeDomainContract.mjs";

const rules = new Map();
function register(names, scope, error) {
  for (const name of names.split(/\s+/).filter(Boolean)) {
    if (rules.has(name)) throw new Error("Duplicate ordinary send policy for " + name);
    rules.set(name, { scope, error });
  }
}
const resource = (type, id) => typeof id === "string" && id ? type + ":" + id : null;
const id = type => ([value]) => [resource(type, value)];
const identity = ref => [resource("session", ref?.sessionId), resource("logical", ref?.logicalSessionId),
  resource("binding", ref?.bindingId ?? ref?.providerBindingId)];
const referenceKeys = ref => [...identity(ref), resource("request", ref?.preparedMessagePolicy?.delegation?.requestId),
  resource("delegationOwner", ref?.preparedMessagePolicy?.delegation?.mainSessionId),
  resource("logical", ref?.preparedMessagePolicy?.delegation?.mainSessionId),
  resource("session", ref?.preparedMessagePolicy?.delegation?.ownerSessionId), resource("logical", ref?.metadata?.session?.workerSessionId),
  resource("logical", ref?.metadata?.logicalRoute?.workerSessionId), resource("agent", ref?.metadata?.session?.agentId),
  resource("project", ref?.metadata?.session?.projectId), resource("workspace", ref?.metadata?.logicalRoute?.activeWorkspaceId)];
const session = id("session"), worker = id("logical"), agent = id("agent");
const reference = ([ref]) => identity(ref);
const unavailable = "SESSION_NOT_AVAILABLE";
const deletion = () => unavailable;
register("createOwnedSession", ([input]) => [resource("logical", input?.logicalSessionId)]);
register("updateSessionOwnership patchOwnedSessionMetadata", id("logical"));
register("tombstoneOwnedSession", id("logical"), () => unavailable);
register("archiveSession", session, ([, archived = true]) => archived ? unavailable : "SESSION_BUSY");
register("deleteSession", session, () => unavailable);
register("bindSessionToWorkerSession bindSessionToProject projectTaskBindSession setSessionKind coordinationCoreDetachSession bindExistingManagedSessionAgent grantSessionCapability", session);
register("claimSessionCleanupItem", ([,,item]) => [resource("logical",item.workerSessionId), ...identity(item)], deletion);
register("saveCleanupReviews enqueueSessionCleanup retainSessionCleanupItem", false);
register("setWorkerSessionArchived", worker, ([, archived]) => archived ? unavailable : "SESSION_BUSY");
register("projectTaskUpdateWorkerSession projectTaskReviseWorkerSession projectTaskDeleteWorkerSession coordinationTurnPolicyChanged", worker);
register("beginAuthorizedWorkerSessionDeletion beginWorkerSessionDeletionOperation markWorkerSessionDeletion finalizeWorkerSessionDeletion", worker, deletion);
register("updateRoleWithRegistrySkills updateRole deleteRole deleteAgent setAgentRegistrySkills coordinationCoreUnbindSession", agent);
register("projectTaskUpdateProject updateProject", id("project"));
register("projectTaskDeleteProject", id("project"), deletion);
register("retireDeletedProjectDiscussion", ([, sessionId]) => [resource("session", sessionId)], deletion);
register("updateSessionAbilities activateSessionAbilityMentions resetStartupSessionBinding removeSessionApplicationBinding", reference);
register("retireLogicalSessionWorkspace restoreLogicalSessionWorkspace beginSessionToolCatalogRefresh cancelSessionToolCatalogMaterialization", id("logical"));
register("beginWorkspaceTransition freezeSessionRecoveryAttempt rebindActiveWorkspacePath commitManagedProviderWorkspaceProjection writeSessionToolCatalogDesired applySessionToolCatalogReceipt failSessionToolCatalogRefresh invalidateSessionToolCatalogAppliedProof markSessionToolCatalogRecoveryRequired recordSessionToolCatalogPendingReceipt", reference);
register("retireRepositoryWorktreeSessions", ([workspace, bindings]) =>
  [resource("workspace", workspace), ...(bindings ?? []).flatMap(identity)], () => unavailable);
register("upsertSession upsertManagedProviderSession", ([value]) => [resource("session", value?.id)]);
register("coordinationCoreBindSession", ([value]) => [resource("session", value?.sessionId), resource("logical", value?.sessionId)]);
register("commitProviderSessionRoute", ([value]) => [resource("session", value?.routeInput?.legacySessionId)]);
register("persistSessionModelConfiguration persistSessionPermissions", ([value]) => identity(value?.reference));
register("updateProviderHistoryDelivery", id("binding"));

// Drafts are independent of normal sends. Card submissions recheck the revision at message admission.
register("saveMessageInteraction", false);

// These receipts and live projections already have in-memory authorities.
register(`
upsertProviderModelUsage recordSkillRuntimeEvent recordScheduledSessionEvent advanceFeishuDeliveryCursor
mcpRecordRuntimeEvent recordLegacyHistoryRepair pinSession reorderSessions acknowledgeKnowledgeEffect
writePlatformOperationReceipt recordArtifactBackupReceipt
completeArtifactBackupEffect claimDueScheduledSessionTasks createScheduledSessionRun
createScheduledSessionTask updateScheduledSessionRun updateScheduledSessionTask commitScheduledDispatch
commitScheduledWorkEvent claimFeishuInboundEvent createFeishuBot updateFeishuBot deleteFeishuBot
replaceFeishuPairingCode consumeFeishuPairingCode revokeFeishuBinding updateFeishuBindingChat
assignFeishuSession releaseFeishuAssignment feishuDeliveredItemIds beginClientImageUpload
appendClientImageUpload removeClientImageUpload cleanupClientImageUploads initializeClientImageUploadSchema
markArtifactMaintenanceComplete reconcileArtifactReadReservations
memorySchedulerResumeBlockedMemoryExtractionJobs memorySchedulerSkipDeletedSessionExtractionJobs
memorySchedulerFinishMemoryExtractionJob workerSessionSummaryRequest workerSessionSummaryCancel workerSessionSummaryBlock workerSessionSummaryFail
workerSessionSummaryClaim benchmarkCreateExperiment benchmarkRunCreateAttempt benchmarkRunLinkReceipts
benchmarkRunSaveGateDecision benchmarkRunSaveReport benchmarkRunTransitionExperiment
setMessageQueuePaused benchmarkRunUpdateAttemptControl initializeBenchmarkSchema projectLiveMessageStart projectLiveMessageEnd
ingestProviderEvent ingestProviderObservation saveProviderToolResults admitUserMessage recordMessageDispatchReceipt
stageActiveMessageAudits settleRuntimeQueueDispatch markSessionMessagesRead markFeishuItemDelivered
touchSessionProjectionDependency setRuntimeState acknowledgeProviderOutbox recordProductEvent
markProductEventPublished markProductEventsPublished claimCoordinationEffect settleCoordinationEffect projectDispatchAudit
stageStandaloneMemoryAudit settleStandaloneMemoryAudit commitMemoryInjection claimClientCommandReceipt
settleClientCommandReceipt memorySchedulerEnqueueMemoryExtraction memorySchedulerBackfillMemorySourcePage
recordArtifactSearchUsage indexArtifactMetadata
pruneExpiredReliableMessageReceipts initializeReliableMessageSchema upsertTimelineItemProjection
drainArtifactIndexJobs adoptCompatibleSessionToolCatalogDefinition setActiveChoicePrompt clearActiveChoicePrompt applyProviderChoicePrompt
`, false);
register("mcpUpdateAssignment coordinationCoreRegisterAgent", ([input]) => [resource("agent", input?.agentId)]);
register("coordinationCoreRegisterRole", ([input]) => [resource("agent", input?.roleId)]);
register("recordSessionForkTarget beginSessionForkFinalization", ([, target]) => [resource("session", target)]);
register("commitSessionFork", ([, , target]) => [resource("session", target)]);
register("commitUnpromptedBinding commitSessionRecoveryBinding", ([input]) => [resource("binding", input?.expectedSourceBindingId)]);
register("commitWorkspaceTransition", ([, binding]) => [resource("logical", binding?.logicalSessionId)]);
register("coordinationRequestCancel coordinationRequestRetry", ([, request]) => [resource("request", request)]);
register("coordinationRequestCancelForMain coordinationShadowRevise", id("delegationOwner"));
register("coordinationRequestFinish coordinationRequestPublishDispatch coordinationRequestPublish coordinationRequestRecordNativeReceipt", id("request"));
register("coordinationRequestSettleNativeTurn", id("logical"));
register("coordinationRequestRelate", ([, relation, target]) => relation === "cancel" ? [resource("request", target)] : []);

register("confirmChildDeliveryIntent", ([, workerSessionId]) => [resource("logical", workerSessionId)]);
register("setWorkerSessionCreationState markWorkerSessionCreationPending commitWorkerSessionCreationReady recordWorkerSessionCreationFailure", worker);
register("commitWorkerSessionDeletionSessionStop advanceWorkspaceTransition", reference);
register("prepareWorkerSessionDeletionSessionStop", session);

// These commands publish committed facts. Refresh prepared contexts only when their observed reads overlap.
register(`
createRoleWithRegistrySkills cancelSessionRecoveryAttempt claimSessionRecoveryBoundary
recordSessionRecoveryReplacement replaceSessionRecoveryReplacement requestSessionRecoveryCancellation
retryUnstartedSessionRecoveryAttempt saveSessionRecoveryManifest persistClaudeSessionIdentity
createMcpInteractionItem settleMcpInteractionItem mcpEnqueueCleanup mcpSaveVerified mcpSetEnabled
mcpFinishCleanup mcpRetryCleanup mcpReplacePackage mcpReplaceConfig mcpRecordCheckSuccess
mcpRecordCheckFailure mcpRemove createRegistrySkill updateRegistrySkill deleteRegistrySkill
createSkillDeletionOperation updateSkillDeletionOperation createInstallOperation advanceInstallOperation
issuePlatformConfirmation resolvePlatformConfirmation consumePlatformConfirmation ensureBuiltinComputerUse
reconcileInterruptedSkillInstallations importLegacyHistoryRepair importMissingProviderTurns
failSessionRecoveryAttempt createAgent invalidateProviderSessionProjections sshWorkspaceRemoveConnection sshWorkspaceRegisterConnection
sshWorkspaceRegisterWorkspace sshWorkspaceRecordObservation sshWorkspaceRecordConnectionState
workerSessionSummaryComplete putProjectCodeReceipt changeClientInspectorMemory
ensureFirstRunAssistantGreeting createSession closeSession renameSession
createWorkerSession createProject createWorkspace createUserMessageDelivery
updateMessageDelivery createSessionContextReference updateSessionContextReference
deleteSessionContextReference transitionClientInteraction beginMessageDispatch
recordMessageDispatchFailure completeParentStopMessage cancelQueuedUserMessage withdrawUnreceivedUserMessage
deleteUnreceivedUserMessage rerouteUnsentMessageDelivery clearItems markProviderIngressDegraded
settleTaskSessionExecution settleWorkerSessionWorkspaceContinuation reconcileWorkerSessionExecutionPage
claimProviderTerminalEffect settleProviderTerminalEffect recoverProviderTerminalEffects claimSessionUserInput
settleSessionUserInput coordinationCoreDetachMissingSessionBindings coordinationCoreRegisterService
coordinationCoreUpdateService coordinationCoreAddServiceConsumer sessionChannelRequestChannel
sessionChannelConfirmRequest
sessionChannelRejectRequest sessionChannelFailRequest sessionChannelSendMessage sessionChannelRevokeChannel
sessionChannelUpdateDelivery sessionChannelClaimDelivery sessionChannelResolveDeliveryRoute
channelMailboxRecoverInterruptedBatches channelMailboxReconcileUncertainBatches
channelMailboxCandidates channelMailboxWaitMs channelMailboxPrepareBatch channelMailboxPrepareMixedReports
channelMailboxMark sessionMailboxSetPaused sessionMailboxMutate sessionMailboxValidate
sessionMailboxCancelQueued sessionMailboxRetargetUnstarted sessionMailboxAdopt
sessionMailboxCanDispatchOperation sessionMailboxReportDispatchBlock sessionMailboxDispatchDecision
sessionMailboxValidateOperation sessionMailboxEnqueueExternalOperation sessionMailboxReceiveEvent
sessionMailboxImportQueuedAutomations sessionMailboxSettleAdopted executionChecklistSave
executionChecklistPublish executionChecklistMutate executionChecklistControl executionChecklistGoalCommand
executionChecklistRetireLegacyContinuations executionChecklistRepositorySave
executionChecklistRepositorySaveRuntime executionChecklistRepositoryWait executionChecklistRepositoryClearWait
executionChecklistRepositoryBindBatch coordinationProgressEnsure coordinationProgressAttach
coordinationProgressScheduleDispatch coordinationProgressSchedule coordinationProgressRemoveBatchCard
coordinationProgressRefresh coordinationProgressRefreshGroup coordinationProgressMilestone
coordinationProgressAnnotate coordinationProgressCorrelateReports coordinationProgressScheduleWorkerSession
coordinationProgressAdoptManualWorkerSession coordinationProgressAnnotateHostReports coordinationProgressReport
verificationBudgetSetDefault verificationBudgetUpdatePolicy verificationBudgetReserve verificationBudgetFinish
verificationBudgetExtend verificationBudgetStop verificationBudgetRequestResume verificationBudgetRecover
verificationBudgetControl verificationBudgetNotifyPaused verificationBudgetResumeBudget
verificationBudgetOnRuntimeEvent coordinationShadowReserve coordinationShadowRetryAfterLifecycleChange
coordinationShadowChannelRecipient coordinationShadowRecordDelivery
coordinationShadowAdmitReadyChildren coordinationShadowRestoreUnstartedDeliveryNotice
coordinationShadowPublish coordinationShadowAdmit coordinationShadowDeliverRequest
coordinationShadowReconcileMailbox coordinationShadowRecover coordinationShadowAnswer
coordinationShadowDeliveryBlocked taskCoordinationUpdate taskCoordinationRetireDuplicateCreation
taskCoordinationAcceptDispatch taskCoordinationDeliverChild taskCoordinationSetAutoReclaim
taskCoordinationReclaimAll taskCoordinationRetryDispatch
taskCoordinationOnRuntimeEvent taskCoordinationScheduleReports taskCoordinationObserveChildOperation
taskCoordinationActivateShadow taskCoordinationHandleModeChanged taskCoordinationFlushReports
taskCoordinationRecordResultReceipt taskCoordinationReconcileReportedResult taskCoordinationResumeManagement
taskCoordinationRecover coordinationDecisionPropose coordinationDecisionPublish
coordinationDecisionReconcilePlan coordinationDecisionRepairExisting coordinationDecisionRetire
coordinationDecisionAnswer coordinationDecisionRecoverLegacyPage executionChecklistContinuationChanged
executionChecklistContinuationAdvanceProjectTaskSession executionChecklistContinuationSchedule executionChecklistContinuationReconcile
executionChecklistContinuationDrive executionChecklistContinuationUpdate executionChecklistContinuationNotice
executionChecklistContinuationPublish executionChecklistContinuationApplyEvent
executionChecklistContinuationOnDependencyChanged executionChecklistContinuationBindInstructionResume
executionChecklistContinuationRetargetOperation executionChecklistContinuationBindDecisionAnswer
executionChecklistContinuationRecordDeliveredChild executionChecklistContinuationPauseTurn
executionChecklistContinuationRecover
sessionCollaborationCreateWorkerSession sessionCollaborationRelateWorkerSessions sessionCollaborationShareArtifact
sessionCollaborationPrepareChildWorkerSessionsBatch sessionCollaborationPrepareWorkerSessionCreation
sessionCollaborationCompleteWorkerSessionCreation sessionCollaborationCompleteWorkerSessionStart
sessionCollaborationPrepareChannelRequestTarget coordinationRequestAdmit coordinationRequestMigrateQueued
coordinationRequestSchedule coordinationRequestPrepareRun coordinationRequestSaveContext
coordinationRequestPrepareSessionCreation coordinationRequestBeginExecution coordinationRequestPreview
coordinationRequestProjectFailure coordinationRequestPublishStatus coordinationRequestWakeDependents
coordinationRequestReclaim coordinationRequestCompleteReclaim coordinationRequestFailReclaim
coordinationRequestRecover coordinationTurnQueueContinuation coordinationTurnRecoverPendingShadowReviews
coordinationTurnRecover coordinationTurnAdmit coordinationTurnCheckpoint coordinationTurnProgress
coordinationTurnApplyPlan coordinationTurnSettle childDeliveryClaimOperation childDeliveryWake
childDeliveryRequestShadowDelivery childDeliveryPrepareStartupCleanup childDeliveryPrepareShadow
childDeliveryCommitShadow childDeliveryPreparationFailed childDeliveryRefreshInputs
childDeliveryResumeChangedSource childDeliveryAdvance childDeliveryClaimCleanupResource childDeliveryPark
childDeliveryRetry childDeliveryOnRepositoryCommitReleased childDeliveryRecover childDeliveryOnRuntimeEvent
childReclamationSchedule childReclamationFailed childReclamationPurge recoverCoordinationTurns
recoverCoordinationShadowReviews requestNativeChildReclamation withdrawNativeChildReclamation requestNativeChildRevision retryChildModelReview
resolvePendingChildRequest reconcileChildReclamationHistory removeUnstartedCoordinationMessage scheduleSessionMailboxWake
notifySessionMailbox synchronizeChannelDeliveryQueue prepareSessionChannelDeliveryDispatch
settleCoordinationDeliveryDispatch childDeliveryNotifyShadowBlocked mutateExecutionChecklistTool
mutateSessionMailboxTool recordManualChildStop maintainCleanupClaims recoverCoordinationEffects
synchronizeMailboxQueuePage admitVerificationExecution prepareCoordinationDispatchExecution
commitCoordinationDispatchExecution failCoordinationDispatchExecution prepareCoordinationShadowCreation
commitCoordinationShadowCreation failCoordinationShadowCreation scheduleCoordinationShadowRequests
admitCoordinationShadowDelivery retryRejectedCoordinationEffect beginParentChildStop completeParentChildStop
changeWorktreeAutoFollow prepareChildDiscard recordChildDiscardDecision finishChildDiscardDecision
commitInitialMessageTitle finalizeConflictResolutionLaunch upsertGitWorkspaceSnapshot
updateWorkerSessionDeletionOperation markWorkerSessionWorktreeRemoved recordConflictSessionCleanup createWorktreeIntegrationJob
createWorktreeIntegrationJobIdempotently retireWorktreeIntegrationJob createRepositoryIntegrationRun
updateRepositoryIntegrationItem updateRepositoryIntegrationRun updateWorkspaceTransition
recordProviderThreadBinding clearSessionRuntimeReleaseReceipt markSessionRuntimeReleased
claimWorkspacePathEffect prepareSessionRuntimeRestore settleSessionRuntimeRestore cancelWorkerSessionDeletionWakeups
markProjectInitializationWorkspaceOwned rollbackProjectInitializationResources
registerProjectGitBinding retirePreparedProjectWorkspace beginProjectBranchChange finishProjectBranchChange
recordStartupSessionCompensationFailure claimWorkspaceProviderEffect settleWorkspaceProviderEffect
recordChildStartupWorktreeIntent claimWorktreeForStartup transitionWorktreeIntegrationJob
claimArchivedSessionRuntimeRelease settleArchivedSessionRuntimeRelease claimWorkerSessionDeletionPass
settleWorkerSessionDeletionPass holdWorkerSessionDeletionOutcome holdWorktreeIntegrationOutcome allocateProjectSessionStartup
allocateProjectSessionProviderBinding recordProjectSessionWorktreePrepared recordProjectSessionSessionBound
acceptProjectSessionProviderProof recordProjectSessionProviderActivation commitProjectSessionStartupReady
takeProjectSessionStartupLease reconcileAbandonedStartupEffect claimProjectSessionStartupEffect
resolveProjectSessionStartupEffect recordProjectSessionInitialTurnReceipt
recordProjectSessionInitialTurnFailure beginProjectSessionCompensation
releaseProjectSessionCompensationSession completeProjectSessionCompensation projectTaskCreateProject
projectTaskCreateWorkerSession projectTaskRejectWorkerSessionAcceptance projectTaskRecordAcceptanceAssessment
projectTaskAddDependency projectTaskRemoveDependency prepareChildDeliveryApproval
issueChildDeliveryIntent rejectWorkerSessionCompletionNonDirectAttempt resolveWorkerSessionDeliveryProof
captureWorkerSessionIntegrationSnapshot prepareWorkerSessionIntegrationApproval confirmWorkerSessionIntegrationApproval
claimSessionWorkspaceCreation recordSessionWorkspaceCreationResult recordSessionWorkspaceCreationFailure
claimSessionFork recordSessionForkFailure appendSessionForkTimeline settleManagedSandboxTurn
allocateManagedSandboxStartup recordManagedSandboxPrepared recordManagedSandboxSessionBound
releaseManagedSandboxStartup recordManagedSandboxFailure claimManagedSandboxEffect settleManagedSandboxEffect
commitManagedSandboxReady enqueueWorkspaceTransitionContinuation recoverWorkspaceTransitionContinuations
recordWorkspaceContinuationRequeued recordWorkspaceContinuationStarted recordWorkspaceContinuationSettled
createRoleWithRegistrySkillsIdempotently createUserMemoryRecord updateUserMemoryRecord setUserMemoryRevoked
reviewUserMemoryRecord rollbackUserMemoryAudit sceneCreateScene sceneExecuteCommand sceneBindSession
scenePreviewCommand sceneCommitPreview memoryLifecyclePreserveBeforeCompaction memoryLifecycleConsolidate
memoryLifecycleRollbackConsolidation mutateProjectChatOperation commitMemoryExtraction
commitLegacyMemoryClassification commitMemoryRecall commitMemoryApplicablePreferences commitMemorySelection
commitMemoryEmbedding executeMemoryToolOperation searchMemoryHub proposeMemorySkill registerMemoryTool
commitMemoryTopicProfile reserveMemoryTopicRequest commitContextReferenceCreate commitContextReferenceUpdate
commitContextReferenceDelete artifactCommitWorkerSessionDisposalDatabase artifactCreateReference
artifactCreatePreparedWorkerSessionReference artifactRevokeReference artifactSetVersionKept artifactUpdateMetadata
artifactRestoreArtifact artifactSupersede artifactRevokeArtifact artifactAcknowledgePendingReference
admitArtifactFileEffect commitArtifactExistingPromotion prepareArtifactRestoreEntry commitArtifactRestoreEntry
commitArtifactChildDelivery recoverArtifactContentOperation claimArtifactOrphan prepareArtifactPatch
prepareArtifactStorageMigration prepareArtifactVisibility commitArtifactDownload commitArtifactExport
commitArtifactMaterialize commitArtifactPromotion prepareArtifactCreate prepareArtifactOwnership
prepareArtifactRetiredRelocation prepareArtifactPublish prepareArtifactPublishAndRepin commitArtifactMutation
prepareArtifactPage commitArtifactPage cancelArtifactPage commitArtifactEvidence stageChildArtifactCleanup
collectChildArtifactCleanup claimChildArtifactCleanupFile finishChildArtifactCleanupFile
recordChildArtifactCleanupFailure drainSessionErasurePage advanceSessionErasure replaySessionErasure
persistCreatedProviderSession
commitCreatedSessionReservation releaseLiveQueuedMessage decideRuntimeQueueOperation recordRuntimeQueueBlock
rerouteRuntimeQueueOperation endMessageReceiptWait recoverRuntimeQueueOperation claimRuntimeQueueOperation
claimIdleUserDispatch prepareRuntimeQueueDispatch claimPreparedProjectSessionLaunch
touchClientProviderReadiness
`, null);

for (const name of storeDomainOperationInventory.writes) {
  if (!rules.has(name)) throw new Error("Missing ordinary send policy for " + name);
}
if (rules.size !== storeDomainOperationInventory.writes.length) throw new Error("Obsolete ordinary send policy");

// Compound commands may also change authorization without a resource ID at admission.
const authorityTables = new Set([
  "memories", "session_context_references",
  "provider_thread_bindings", "logical_sessions", "session_capability_grants", "session_ability_preferences",
  "session_ability_activations", "mcp_server_registry", "mcp_server_package_versions", "agent_skill_links",
  "skill_registry", "session_tool_catalog_materializations", "coordination_requests", "coordination_shadow_sessions"
]);

export class OrdinarySendPolicy {
  scopes = new Map();
  tables = new Map();
  globalAuthority = new Map();
  capture = new AsyncLocalStorage();
  revision = 0;
  uncertainRevision = 0;
  uncertainWriter = null;
  tableWriters = new Map();

  observe(tables) {
    const dependency = this.capture.getStore();
    if (dependency) for (const table of tables ?? []) dependency.tables.add(table);
  }

  async prepare(load) {
    const start = this.revision;
    const dependencies = { tables: new Set() };
    const ref = await this.capture.run(dependencies, load);
    this.observe(dependencies.tables);
    ref.ordinaryTables = [...dependencies.tables];
    const epoch = this.epoch(ref);
    if (epoch > start || epoch === null) {
      this.assertAllowed(ref);
      const changes = {
        sessionId: ref.sessionId, start, epoch,
        scopes: referenceKeys(ref).filter(key => this.scopes.get(key)?.version > start)
          .map(key => ({ key, method: this.scopes.get(key).writer })),
        tables: ref.ordinaryTables.filter(table => this.tables.get(table) > start)
          .map(table => ({ table, method: this.tableWriters.get(table) })),
        unclassifiedWrite: this.uncertainRevision > start ? this.uncertainWriter : undefined
      };
      const error = new Error("Session policy changed during preparation.");
      error.stack += "\nPreparation conflict: " + JSON.stringify(changes);
      // A concurrent write invalidated the preparation, not necessarily the binding.
      throw Object.assign(error,
        { code:"SESSION_BUSY", statusCode:409, dispatchState:"not_sent" });
    } else if (ref.ordinaryScopeEpoch != null) {
      ref.ordinaryScopeEpoch = epoch;
      if (ref.ordinaryDispatch) ref.ordinaryDispatch.epoch = epoch;
    }
    return ref;
  }

  dispatchEpoch(ref) {
    let version = this.uncertainRevision;
    for (const key of referenceKeys(ref)) {
      const scope = this.scopes.get(key);
      if (scope?.pending.size) return null;
      version = Math.max(version, scope?.version ?? 0);
    }
    for (const table of ref.ordinaryTables ?? []) {
      if (authorityTables.has(table)) version = Math.max(version, this.globalAuthority.get(table) ?? 0);
    }
    return version;
  }

  epoch(ref) {
    let version = this.dispatchEpoch(ref);
    if (version === null) return null;
    for (const table of ref.ordinaryTables ?? []) version = Math.max(version, this.tables.get(table) ?? 0);
    return version;
  }

  assertAllowed(ref) {
    const preparedAt = ref.ordinaryScopeEpoch ?? ref.ordinaryDispatch?.epoch;
    for (const key of referenceKeys(ref)) {
      const scope = this.scopes.get(key);
      // A cached live send can reach the Provider before its SQLite write. A
      // committed deletion permanently retires any earlier preparation.
      const retired = preparedAt != null && scope?.deletionVersion > preparedAt;
      if (!retired && !scope?.pending.size) continue;
      const code = retired || [...scope.pending.values()].includes(unavailable) ? unavailable : "SESSION_BUSY";
      throw Object.assign(new Error(code === unavailable ? "Session is not available." : "Session policy is changing."),
        {code, statusCode:409, dispatchState:"not_sent"});
    }
  }

  begin(method, args) {
    const rule = rules.get(method);
    if (!rule.scope) return;
    const keys = new Set(rule.scope(args).filter(Boolean));
    if (!keys.size) return;
    const token = Symbol();
    const scopes = [];
    for (const key of keys) {
      const scope = this.scopes.get(key) ?? {pending:new Map(), version:0};
      this.scopes.set(key, scope);
      scope.writer = method;
      scope.version = ++this.revision;
      scope.pending.set(token, rule.error?.(args) ?? "SESSION_BUSY");
      scopes.push(scope);
    }
    return () => {
      for (const scope of scopes) {
        scope.pending.delete(token);
        scope.writer = method;
        scope.version = ++this.revision;
      }
    };
  }

  committed(method, tables, authorityChanges) {
    if (rules.get(method)?.scope === false) return false;
    if (!tables) {
      this.uncertainWriter = method;
      this.uncertainRevision = ++this.revision;
      return true;
    }
    if (!tables.length || method === "archiveSession") return false;
    // Compound commands can also update resources outside their primary scope.
    const version = ++this.revision;
    for (const table of tables) {
      this.tables.set(table, version);
      this.tableWriters.set(table, method);
      if (authorityTables.has(table) && !authorityChanges?.tables?.includes(table)) this.globalAuthority.set(table, version);
    }
    for (const key of authorityChanges?.keys ?? []) {
      const scope = this.scopes.get(key) ?? {pending:new Map(), version:0};
      scope.version = version;
      if (rules.get(method)?.error === deletion) scope.deletionVersion = version;
      scope.writer = method;
      this.scopes.set(key, scope);
    }
    return true;
  }
}
