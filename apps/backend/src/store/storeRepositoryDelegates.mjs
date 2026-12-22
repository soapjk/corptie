// CorptieStore is the stable public Store API. These entries preserve its
// methods while keeping repository-owned operations beside their repositories.
const foundationalDelegates = Object.freeze({
  sessionOwnershipRepository: [
    "createOwnedSession", "getSessionOwnership", "updateSessionOwnership", "listOwnedSessionEventsAfter",
    "listOwnedSessionChildren", "tombstoneOwnedSession", "readOwnedSessionHierarchyPage", "patchOwnedSessionMetadata"
  ],
  skillRegistryRepository: [
    "listRegistrySkills", "getRegistrySkill", "createRegistrySkill", "updateRegistrySkill",
    "deleteRegistrySkill", "registrySkillDeletionImpact", "createSkillDeletionOperation",
    "updateSkillDeletionOperation", "getSkillDeletionOperation", "listRegistrySkillIdsForAgent",
    "listRegistrySkillsForAgent", "recordSkillRuntimeEvent", "getSkillRuntimeEvent",
    "listSkillRuntimeEvents", "createInstallOperation", "getInstallOperation", "advanceInstallOperation", "listPendingInstallOperations"
  ],
  agentRepository: [
    "createRoleWithRegistrySkills", "createRoleWithRegistrySkillsIdempotently",
    "updateRoleWithRegistrySkills", "setRoleRegistrySkills",
    "createAgentWithRegistrySkills", "createAgentWithRegistrySkillsIdempotently",
    "updateAgentWithRegistrySkills", "setAgentRegistrySkills"
  ],
  workspaceRepository: [
    "upsertGitWorkspaceSnapshot", "listGitRepositories", "listWorktreeRepositorySummaries", "listWorktreeRegistrations", "createWorkspace",
    "listWorkspaces", "getWorkspace", "presentWorkspace", "getGitRepositoryForWorkspace",
    "resolveWorkspaceRoot", "getGitRepository", "resolveWorkspacePath",
    "getMainGitWorktree", "listGitWorktrees", "listGitWorktreesByIds", "listAllGitWorktrees", "getGitWorktree", "readStartupWorktreeRegistration"
  ],
  sessionRouteRepository: [
    "createLogicalSessionRoute", "getLogicalSession", "getLogicalSessionByLegacySessionId",
    "getLogicalSessionByName", "findLogicalSessionsByName",
    "getLogicalSessionByProviderThreadId", "getLogicalSessionByProviderSessionId",
    "deleteLogicalSessionByLegacySessionId", "listLogicalSessionsByWorkspaceId",
    "rebindActiveWorkspacePath", "getProviderThreadBinding",
    "getAgentSessionBinding", "getAgentSessionBindingByProviderSession",
    "listProviderThreadBindings", "listActiveProviderSessionIds",
    "hasUnsettledSessionRuntimeWork", "getSessionRuntimeBlocker", "recordProviderThreadBinding",
    "assertLogicalSessionRoute", "retireLogicalSessionWorkspace",
    "restoreLogicalSessionWorkspace", "assertLogicalProjectSessionBinding"
  ],
  sessionToolCatalogRepository: [
    "getSessionToolCatalogMaterialization", "listSessionToolCatalogMaterializations",
    "writeSessionToolCatalogDesired",
    "beginSessionToolCatalogRefresh", "applySessionToolCatalogReceipt",
    "failSessionToolCatalogRefresh", "invalidateSessionToolCatalogAppliedProof",
    "markSessionToolCatalogRecoveryRequired", "adoptCompatibleSessionToolCatalogDefinition",
    "recordSessionToolCatalogPendingReceipt", "cancelSessionToolCatalogMaterialization"
  ],
  sessionRecoveryRepository: [
    "readUnpromptedBinding", "getSessionRecoveryAttempt", "getSessionRecoveryAttemptByIdempotency",
    "listSessionRecoveryAttempts", "listResumableSessionRecoveryAttempts",
    "freezeSessionRecoveryAttempt", "claimSessionRecoveryBoundary",
    "retryUnstartedSessionRecoveryAttempt", "listSessionEventsThrough",
    "listSessionRecoveryEventSample", "saveSessionRecoveryManifest",
    "recordSessionRecoveryReplacement", "replaceSessionRecoveryReplacement",
    "requestSessionRecoveryCancellation", "cancelSessionRecoveryAttempt",
    "failSessionRecoveryAttempt", "commitUnpromptedBinding", "commitSessionRecoveryBinding",
    "listSessionRecoveryBindingAudit"
  ],
  workspaceTransitionRepository: [
    "beginWorkspaceTransition", "updateWorkspaceTransition", "updateProviderHistoryDelivery", "commitWorkspaceTransition",
    "getReusableProviderBinding", "getWorkspaceTransition", "getPendingWorkspaceTransition",
    "getLatestCommittedWorkspaceTransition", "listWorkspaceTransitionsAwaitingContinuation",
    "updateWorkspaceTransitionContinuation", "listPendingWorkspaceTransitions"
  ],
  sessionCapabilityRepository: [
    "grantSessionCapability", "revokeSessionCapability", "sessionHasCapability",
    "listSessionCapabilities"
  ],
  // Timeline item upserts only project events already committed by ingestion.
  timelineMutationRepository: [
    "upsertTimelineItemProjection", "getExecutionPlanState", "upsertExecutionPlanState",
    "removeItem", "clearItems", "getQueuedItems",
    "listSessionTimelineRevisions", "sessionTimelineRevision", "sessionTimelineChangesAfter"
  ],
  legacyHistoryRepository: [
    "listLegacyHistoryRepairCandidates", "getLegacyHistoryRepair",
    "recordLegacyHistoryRepair", "importLegacyHistoryRepair", "importMissingProviderTurns", "rollbackLegacyHistoryRepair"
  ],
  automationRepository: [
    "createScheduledSessionTask", "getScheduledSessionTask", "listScheduledSessionTasks",
    "listWorkerSessionIdsWithPendingScheduledWake", "hasPendingScheduledWakeForWorkerSession",
    "listSessionIdsWithPendingScheduledWake", "sessionScheduleIndicators", "updateScheduledSessionTask",
    "claimDueScheduledSessionTasks", "listExpiredActiveScheduledSessionTasks",
    "createScheduledSessionRun", "getScheduledSessionRun", "getScheduledSessionRunByKey",
    "getScheduledSessionRunForAgentTask", "listScheduledSessionRuns",
    "listScheduledSessionRunsForTasks", "countActiveScheduledSessionRuns",
    "countPendingScheduledSessionRunsForLogicalSession", "listExpiredScheduledSessionRuns",
    "updateScheduledSessionRun", "recordScheduledSessionEvent", "listScheduledSessionEvents"
  ],
  agentWorkQueueRepository: [
    "enqueueAgentTask", "enqueueAgentTaskWithResult", "getAgentTask",
    "getAgentTaskForDelivery", "getAgentTaskForTurn", "terminalTurnForAgentWork",
    "claimRunningAgentTaskForProviderTurn", "getRunningAgentTaskForSession",
    "getRunningAgentTask", "listAgentTasksForSession", "listQueuedAgentTasks",
    "listQueuedAgentTasksForSession", "listAgentIdsWithQueuedWork",
    "listAgentIdsWithUnsettledWork", "listSessionIdsWithUnsettledAgentWork",
    "claimAgentTask", "cancelQueuedUserAgentTask", "updateAgentTask"
  ],
  timelineReadRepository: [
    "getItems", "getItemsForTurn", "getFileChangeItemsForTurn",
    "latestTimelineRowsWithConversationBoundaries", "getTimelineItemWindow",
    "getSessionTimelineHistoryPage", "getLatestTimelineItemWindow",
    "listStoredTimelineEvents", "getSessionItem"
  ],
  runtimeStateRepository: ["getRuntimeState", "setRuntimeState"],
  sessionEventRepository: [
    "hasSessionEvent", "appendSessionEvent", "ensureSessionLog", "listSessionEvents",
    "listSessionAutomationEvents", "listSessionEventPage",
    "listLatestSessionMessageTimes", "listSessionMessageCursors",
    "lastAgentMessageSequence", "markSessionMessagesRead", "lastSessionEventSequence"
  ],
  providerEventRepository: [
    "providerInboxEvent", "insertProviderInboxEvent", "markProviderInboxEvent",
    "providerBindingCursor", "markProviderBindingCursorDegraded",
    "upsertProviderBindingCursor", "upsertSessionTurn", "getSessionTurn",
    "hasSessionTurnForBinding", "upsertSessionContextUsage", "getSessionContextUsage",
    "upsertProviderModelUsage", "getProviderModelUsage", "upsertSessionUsageSnapshot",
    "getSessionUsageSnapshot", "listUnsettledSessionTurns", "hasUnsettledSessionTurn",
    "latestCompletedSessionTurn", "latestFailedSessionTurn", "enqueueEventOutbox",
    "listPendingEventOutbox", "markEventOutboxPublished"
  ],
  messageDeliveryRepository: [
    "getMessageDelivery", "getMessageDeliveryForMessage",
    "getMessageDeliveryForProviderTurn", "updateMessageDelivery", "settleMessageDeliveryFromTurn",
    "rerouteUnsentMessageDelivery"
  ],
  feishuRepository: [
    "listFeishuBots", "getFeishuBot", "createFeishuBot", "updateFeishuBot",
    "deleteFeishuBot", "replaceFeishuPairingCode", "consumeFeishuPairingCode",
    "getFeishuBinding", "listFeishuBindings", "updateFeishuBindingChat",
    "claimFeishuInboundEvent", "revokeFeishuBinding", "getFeishuAssignmentForBot",
    "getFeishuAssignmentForSession", "listFeishuAssignments",
    "initializeFeishuDelivery", "markFeishuItemDelivered",
    "assignFeishuSession", "releaseFeishuSession", "updateFeishuAssignmentCursor"
  ]
});

const domainDelegates = Object.freeze({
  timelineReadRepository: [
    "getItemsForBinding"
  ],
  agentRepository: [
    "listRoles", "getRole", "createRole", "updateRole", "deleteRole",
    "listAgents", "getAgent",
    "migrateAgentAvailability", "createAgent", "updateAgent",
    "deleteAgent"
  ],
  associationAuditRepository: [
    "auditProjectWorkerSessionAssociations", "recordAssociationAudit", "listProjectWorkerSessionAssociationAudit"
  ],
  projectRepository: [
    "createProject", "listProjects", "listClientProjectPage",
    "getProject", "listProjectContributors", "replaceProjectContributors",
    "updateProject", "deleteProject", "assertProjectAssociations"
  ],
  workerSessionRepository: [
    "listWorkerSessionCoordinationDispatches",
    "createWorkerSession", "setWorkerSessionCreationState", "getWorkerSessionCreationOrigin", "listWorkerSessions",
    "listWorkerSessionsByProject", "listWorkerSessionPage", "getWorkerSession",
    "getWorkerSessionWorkspaceContext", "getWorkerSessionBySessionId", "setWorkerSessionArchived",
    "updateWorkerSession", "getWorkerSessionSnapshot", "listWorkerSessionSnapshots",
    "reviseWorkerSession", "assertWorkerSessionAssociations", "addWorkerSessionDependency",
    "removeWorkerSessionDependency", "listWorkerSessionDependencies", "listWorkerSessionDependents"
  ],
  workerSessionHierarchyRepository: [
    "assertParentForCreate", "bumpHierarchyRevision", "hasWorkerSessionChildren", "readWorkerSessionDeliveryParticipation", "hierarchySummaries",
    "listWorkerSessionHierarchyPage", "getWorkerSessionDeliveryBinding", "bindWorkerSessionDeliveryWorktree",
    "assertStandaloneWorktreeMutation", "workerSessionHierarchyAncestors"
  ],
  artifactRepository: [
    "listArtifactsReferencedByWorkerSession", "countArtifactsReferencedByWorkerSession",
    "listArtifactsReferencedBySession", "countArtifactsReferencedBySession",
    "createArtifactMetadata", "getArtifact", "listArtifacts", "resourceArtifactPage",
    "listArtifactContextCandidates", "listArtifactContextVersions", "listArtifactsByProject", "countArtifactsByProject",
    "listArtifactVersionsByArtifactIds", "listArtifactReferencesByArtifactIds",
    "listArtifactAuditByArtifactIds", "updateArtifact", "upsertArtifactSearchDocument",
    "searchArtifactDocuments", "createArtifactVersion", "getArtifactVersion", "relocateArtifactVersion",
    "listArtifactVersions", "createArtifactReference", "getArtifactWorkerCreateOperation",
    "createArtifactWorkerCreateOperation", "getArtifactWorkerPublishOperation", "createArtifactWorkerPublishOperation",
    "getArtifactAuthorizationRecords", "getArtifactReference", "listArtifactReferences", "createWorkerSessionFileReference",
    "getWorkerSessionFileReference", "listWorkerSessionFileReferences", "updateArtifactReference",
    "appendArtifactAudit", "listArtifactAudit", "createArtifactContentOperation",
    "updateArtifactContentOperation", "listIncompleteArtifactContentOperations", "recordArtifactUsage",
    "getArtifactTurnReadUsage", "reserveArtifactTurnRead", "adjustArtifactTurnReadReservation",
    "createArtifactReadReceipt", "getArtifactReadReceipt", "hasArtifactTextReadBoundary",
    "reconcileArtifactTurnReadUsage", "appendArtifactStorageAudit", "listArtifactStorageAudit"
  ],
  repositoryIntegrationRepository: [
    "createRepositoryIntegrationRun", "getRepositoryIntegrationRun", "listRepositoryIntegrationRuns",
    "getLatestRepositoryIntegrationRun", "updateRepositoryIntegrationRun", "updateRepositoryIntegrationItem",
    "createWorktreeIntegrationJob", "createWorktreeIntegrationJobIdempotently", "retireWorktreeIntegrationJob",
    "getWorktreeIntegrationJob", "getWorktreeIntegrationJobByIdempotencyKey", "listWorktreeIntegrationJobs",
    "getLatestWorktreeIntegrationJob", "readIntegrationBlockerId","listOverlappingQueuedJobIds","findReplacementIntegrationJobId","listIntegrationRecoveryIds",
    "listWorktreeIntegrationJobsForWorktree", "getActiveWorktreeIntegrationJobForConflictWorkerSession",
    "listRecoverableWorktreeIntegrationJobs", "updateWorktreeIntegrationJob"
  ],
  sessionEventRepository: [
    "getSessionEventByIdentity", "getSessionEvent"
  ],
  workerSessionCompletionRepository: [
    "createWorkerSessionCompletionIntent", "getWorkerSessionCompletionIntent", "getWorkerSessionCompletionIntentByTokenHash",
    "getWorkerSessionCompletionIntentByRequest", "getWorkerSessionCompletionOperationByIdempotency", "getWorkerSessionCompletionOperation",
    "listWorkerSessionCompletionOperations", "recordRejectedWorkerSessionCompletion", "recordRejectedWorkerSessionCompletionBypass",
    "recordChildDeliveryConsent"
  ],
  workerSessionDeletionRepository: [
    "deleteWorkerSession", "markWorkerSessionDeletion", "beginWorkerSessionDeletionOperation",
    "getWorkerSessionDeletionOperation", "getWorkerSessionDeletionOperationByKey", "listRecoverableWorkerSessionDeletionOperations",
    "updateWorkerSessionDeletionOperation", "markWorkerSessionWorktreeRemoved", "listWorkerSessionDeletionBlockingAssociations",
    "finalizeWorkerSessionDeletion"
  ],
  memorySkillRepository: [
    "readPreferenceCandidates",
    "createMemory", "getMemory", "listMemoriesByOwner", "getSessionMemoryTopics", "upsertSessionMemoryTopics",
    "listMemoriesForExtraction", "findMemoryByContent",
    "readMemoryEvidence", "linkMemorySource", "copyMemorySources", "listActiveMemoryMarkers", "listSourceItemsForMemories",
    "setMemorySourcesChangedListener", "backfillMemorySourcePage", "advanceMemoryExtractionHistory",
    "getMemoryBySourceEvent", "getMemoryExtractionProgress", "setMemoryExtractionProgress",
    "readMemoryMessageWindow", "readExtractionCandidates",
    "getMemoryBackfillProgress", "setMemoryBackfillProgress",
    "enqueueCommittedMemoryMessage", "enqueueMemoryExtraction", "nextMemoryExtractionJob", "nextMemoryExtractionWakeAt",
    "countPendingMemoryExtractionJobs", "resumeBlockedMemoryExtractionJobs",
    "skipDeletedSessionExtractionJobs",
    "finishMemoryExtractionJob", "listMemoryExtractionJobs",
    "getMemoryRememberOperation", "createMemoryRememberOperation",
    "validateMemoryAssociation", "listMemoriesByKind", "listAllMemories", "listUnclassifiedMemories",
    "listMemoryPage", "updateMemory", "deleteMemory",
    "createMemoryAudit", "getMemoryAudit", "listMemoryAudit",
    "rollbackMemoryAudit", "createMemoryRecallAudit", "listMemoryRecallAudit", "listSessionMemoryHits", "listSessionMemoryHitsPage", "hasMemoryStartupRecall", "updateMemoryRecallAuditInjection",
    "decayMemories", "touchMemory", "applyConfidenceDecay",
    "listPromotionCandidates", "promoteMemoryToSkill", "createSkill",
    "getSkill", "listSkillsByAgent", "listDiscoverableSkills",
    "updateSkillStatus", "setMemoryEmbedding", "getMemoryEmbedding",
    "listMemoryEmbeddings", "deleteMemoryEmbedding"
  ],
  collaborationDirectoryRepository: [
    "upsertCollaborator", "getCollaborator", "listCollaborators",
    "removeCollaborator", "createCollaborationSession", "getCollaborationSession",
    "updateCollaborationSession", "upsertReputation", "getReputation",
    "countActiveCollaborations"
  ],
  hubRepository: [
    "cacheHubIntent", "getHubIntentCache", "registerActiveTool",
    "listActiveTools"
  ]
});

export const storeRepositoryDelegateMap = Object.freeze(Object.fromEntries(
  [...new Set([...Object.keys(foundationalDelegates), ...Object.keys(domainDelegates)])]
    .map((key) => [key, Object.freeze([
      ...(foundationalDelegates[key] ?? []), ...(domainDelegates[key] ?? [])
    ])])
));

export function installStoreRepositoryDelegates(StoreClass) {
  const seen = new Set();
  for (const [repositoryKey, methods] of Object.entries(storeRepositoryDelegateMap)) {
    for (const method of methods) {
      if (seen.has(method) || method in StoreClass.prototype) {
        throw new Error(`Duplicate CorptieStore repository delegate: ${method}`);
      }
      seen.add(method);
      Object.defineProperty(StoreClass.prototype, method, {
        configurable: true,
        writable: true,
        value: function (...args) {
          return this[repositoryKey][method](...args);
        }
      });
    }
  }
}
