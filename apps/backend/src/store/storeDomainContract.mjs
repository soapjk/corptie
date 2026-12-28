import { sessionLaunchPreparationDomainOperations } from "./sessionLaunchPreparationDomainContract.mjs";
import { runtimeQueueDomainOperations } from "./runtimeQueueDomainContract.mjs";
import { clientProjectionDomainOperations } from "./clientProjectionDomainContract.mjs";
import { sessionApplicationDomainOperations } from "./sessionApplicationDomainContract.mjs";
import { memoryUserDomainOperations } from "./memoryUserDomainContract.mjs";
import { knowledgeDomainBundleOperations } from "./knowledgeDomainBundleContract.mjs";
import { entityPresentationDomainOperations } from "./entityPresentationDomainContract.mjs";
import { projectWorkspaceDomainOperations } from "./projectWorkspaceDomainContract.mjs";
import { sessionInteractionDomainOperations } from "./sessionInteractionDomainContract.mjs";
import { providerTerminalDomainOperations } from "./providerTerminalDomainContract.mjs";
import { coordinationDomainContract } from "./coordinationDomainContract.mjs";
import { productEventDomainOperations } from "./productEventDomainContract.mjs";
import { clientImageUploadDomainOperations } from "./clientImageUploadDomainContract.mjs";
import { messageDomainOperations } from "./messageDomainContract.mjs";
import { sessionAbilityDomainOperations } from "./sessionAbilityDomainContract.mjs";
import { providerSessionLifecycleDomainOperations } from "./providerSessionLifecycleDomainContract.mjs";
import { providerEventDomainOperations } from "./providerEventDomainContract.mjs";
import { storeRepositoryDelegateMap } from "./storeRepositoryDelegates.mjs";

// This catalog is deliberately explicit. A newly added Store method is NOT
// automatically callable across the boundary, even if its name starts with get.
// A method must execute synchronously, inside one database Worker transaction,
// and accept/return data only. Authorization is owned by the calling Session;
// commands must also revalidate mutable database preconditions in that transaction.
const reads = [
  "pollAutomationNotifications",
  "readStoreWriteReceipt",
  "listSessionRecoveryAttempts",
  "readPlatformAdminSession", "authorizePlatformWorkerSessionCreation", "resolvePlatformSession", "readPlatformStoredSession", "readPlatformStoredUsage",
  "listPlatformSessionDescriptors", "getPlatformSessionDescriptor", "readPlatformOperationReceipt",
  "readBenchmarkSearchReceipt", "benchmarkGetExperiment", "benchmarkListExperiments", "benchmarkGetReport", "benchmarkGetDecision", "benchmarkScope", "benchmarkRunGetExperiment", "benchmarkRunGetGateDecision", "benchmarkRunGetReport", "benchmarkRunListRunReports",
  "readMcpInstallationForUpdate",
  "readUnpromptedBinding", "getSessionRecoveryAttempt", "getSessionRecoveryAttemptByIdempotency", "listSessionRecoveryEventSample",
  "readWorkspaceTransitionProviderSession", "listWorktreeRepositoryRoots", "listWorktreeManagementSessions", "readStartupWorktreeRegistration", "readFailedStartupAllocation", "readWorkerSessionStartupWorktree", "readWorkerSessionWorktreeOccupancy",
  "listFeishuAssignments", "listFeishuBots", "listFeishuBindings", "getFeishuAssignmentForBot", "getFeishuBot", "getFeishuBinding", "readFeishuBotInventory", "readFeishuEnabledAssignmentBots", "readEnabledFeishuAssignments",
  "readClaudeStoredSession", "hasSessionTurnForBinding",
  "rankCollaborationResources", "listActiveProviderSessionIds",
  "readMcpInteractionRoute",
  "getLogicalSessionByName",
  "mcpCredentialMigrationReferences", "mcpList", "mcpDefaultEnabledServerIds", "mcpGet", "mcpInstalledForRequest", "mcpListPackageVersions", "mcpListForAgent", "mcpAssignmentDetailsForAgent", "mcpDeletionImpact", "mcpRuntimeEvents", "mcpLatestRuntimeEvent", "mcpCleanupRows", "mcpPackageReferenced", "mcpCredentialReferenced", "mcpCleanupCount", "mcpRetainedVersion", "mcpAssignment", "mcpEnabledServerRows", "mcpInstallationRevisionRows", "mcpAgentServerRows", "mcpAgentRevisionRows",
  "getRegistrySkill", "getInstallOperation", "registrySkillDeletionImpact", "listSkillRuntimeEvents",
  "countActiveScheduledSessionRuns", "countPendingScheduledSessionRunsForLogicalSession", "getScheduledSessionRun", "getScheduledSessionRunByKey", "getScheduledSessionRunForAgentTask", "getScheduledSessionTask", "listExpiredActiveScheduledSessionTasks", "listExpiredScheduledSessionRuns", "listScheduledSessionEvents", "listScheduledSessionRuns", "listAllGitWorktrees",
  "sshWorkspaceConnection", "sshWorkspaceListConnections", "sshWorkspaceLocation", "sshWorkspaceObservation",
  "readSessionToolMetadata", "readSessionToolBinding", "readProspectiveSessionToolBinding", "readSessionToolInvocation",
  "assertLogicalProjectSessionBinding", "readProjectCodeContext", "requireProjectCodeStartupReceipt", "readProjectStartupReceiptByReference",
  "getLatestProjectCodeSnapshot", "getProjectCodeReceipt", "getProjectCodeReceiptById", "readWorkerSessionCollaborationEdges",
  "getSessionEvent", "workerSessionSummaryPendingPage", "workerSessionSummaryBasis", "workerSessionSummaryGet", "summaryRunningJobs", "summaryMissingJobs", "summaryOutdatedPage", "summaryBlockedJobs", "summaryContextMessages",
  "lastSessionEventSequence", "readDshTimelineRevisions", "readDataRootMigrationBlockers", "readBackendUpgradeBlockers",
  "readDetailFocusWorkerSessions", "readDetailRecentRecalls", "readDetailMemoryHits", "readDetailMemoryPage",
  "readDetailDocumentScope", "readClientInspectorMemory", "readDetailInvalidations", "readClientInspectorScope", "readClientInspectorArtifact", "readClientInspectorMemoryAudit",
  "readClientInspectorOverview", "readClientInspectorRecalls", "readClientInspectorMemoryPage",
  "readWorkspaceTransitionCheckpoint", "readWorkspaceHandoffPage", "listLegacyHistoryRepairCandidates",
  "listUnusableReplacedTaskSessionIds", "listResumableSessionRecoveryAttempts", "listPendingWorkspaceTransitions",
  "listMemoryPage", "listProviderSessionBindings", "listProviderActiveThreads", "hasProviderActiveThread", "providerHasActiveRun",
  "readProviderWorkspaceProof", "firstRunHasProjects", "firstRunHasProviderUsage", "firstRunProjectSession", "firstRunAssistantSession",
  "getCoordinationRequestForUserOperation", "getSessionReferenceData", "getHistoricalSessionReferenceData", "getSession", "getWorkerSession", "getProject", "getAgent", "getWorkspace",
  "getProjectForSessionCreation", "listAgents", "listRegistrySkills", "listScheduledSessionTasks", "latestFailedSessionTurn",
  "listSessions", "listSessionsByWorkerSession", "listSessionsByProject", "listSessionsByAgent",
  "getProjectChatSession", "listSessionPage", "listSessionTitleIdentities",
  "listWorkerSessions", "listWorkerSessionsByProject", "listWorkerSessionPage", "listProjects", "listWorkspaces",
  "getItems", "getSessionItem", "getSessionContextUsage", "getDetail", "getItemsForTurn", "getFileChangeItemsForTurn",
  "getLatestTimelineItemWindow", "getTimelineItemWindow", "getSessionTimelineHistoryPage",
  "sessionTimelineRevision", "sessionTimelineChangesAfter", "listSessionTimelineRevisions",
  "getLogicalSession", "getLogicalSessionByLegacySessionId", "getProviderThreadBinding",
  "getSessionOwnership", "listOwnedSessionEventsAfter",
  "listArtifactsReferencedByWorkerSession", "countArtifactsReferencedByWorkerSession",
    "listArtifactsReferencedBySession", "countArtifactsReferencedBySession",
  "listOwnedSessionChildren", "readOwnedSessionHierarchyPage",
  "getMessageDelivery", "getMessageDeliveryForMessage", "getMessageDeliveryForProviderTurn",
  "getAgentTask", "getRunningAgentTaskForSession", "getSessionRuntimeBlocker",
  "getGitRepository", "getGitRepositoryForWorkspace", "getGitWorktree", "listGitWorktrees",
  "getWorkerSessionDeliveryBinding", "getWorkerSessionWorkspaceContext", "getArtifact", "getArtifactVersion", "getArtifactAuthorizationRecords", "getArtifactReference", "countArtifactsByProject",
  "getRuntimeState", "getSessionContextReference", "listSessionContextReferences"
];
const writes = [
  "createOwnedSession", "updateSessionOwnership", "tombstoneOwnedSession", "patchOwnedSessionMetadata",
  "writePlatformOperationReceipt", "createRoleWithRegistrySkills",
  "benchmarkCreateExperiment", "benchmarkRunCreateAttempt", "benchmarkRunLinkReceipts", "benchmarkRunSaveGateDecision", "benchmarkRunSaveReport", "benchmarkRunTransitionExperiment", "benchmarkRunUpdateAttemptControl",
  "cancelSessionRecoveryAttempt", "claimSessionRecoveryBoundary", "commitUnpromptedBinding", "commitSessionRecoveryBinding", "freezeSessionRecoveryAttempt", "recordSessionRecoveryReplacement", "replaceSessionRecoveryReplacement", "requestSessionRecoveryCancellation", "retryUnstartedSessionRecoveryAttempt", "saveSessionRecoveryManifest",
  "retireLogicalSessionWorkspace",
  "createFeishuBot", "updateFeishuBot", "deleteFeishuBot", "replaceFeishuPairingCode", "consumeFeishuPairingCode", "revokeFeishuBinding", "updateFeishuBindingChat", "claimFeishuInboundEvent", "assignFeishuSession", "releaseFeishuAssignment", "advanceFeishuDeliveryCursor", "feishuDeliveredItemIds", "markFeishuItemDelivered",
  "persistClaudeSessionIdentity",
  "createMcpInteractionItem", "settleMcpInteractionItem",
  "mcpEnqueueCleanup", "mcpSaveVerified", "mcpSetEnabled", "mcpRecordRuntimeEvent", "mcpFinishCleanup", "mcpRetryCleanup", "mcpReplacePackage", "mcpReplaceConfig", "mcpUpdateAssignment", "mcpRecordCheckSuccess", "mcpRecordCheckFailure", "mcpRemove",
  "createRegistrySkill", "updateRegistrySkill", "deleteRegistrySkill", "createSkillDeletionOperation",
  "updateSkillDeletionOperation", "createInstallOperation", "advanceInstallOperation", "recordSkillRuntimeEvent",
  "issuePlatformConfirmation", "resolvePlatformConfirmation", "consumePlatformConfirmation",
  "initializeBenchmarkSchema", "ensureBuiltinComputerUse", "reconcileInterruptedSkillInstallations",
  "setAgentRegistrySkills",
  "recordLegacyHistoryRepair", "importLegacyHistoryRepair", "importMissingProviderTurns", "failSessionRecoveryAttempt", "createAgent", "deleteAgent", "deleteSession", "invalidateProviderSessionProjections",
  "claimDueScheduledSessionTasks", "createScheduledSessionRun", "createScheduledSessionTask", "recordScheduledSessionEvent", "updateScheduledSessionRun", "updateScheduledSessionTask",
  "sshWorkspaceRemoveConnection", "sshWorkspaceRegisterConnection", "sshWorkspaceRegisterWorkspace", "sshWorkspaceRecordObservation", "sshWorkspaceRecordConnectionState",
  "adoptCompatibleSessionToolCatalogDefinition", "applySessionToolCatalogReceipt", "beginSessionToolCatalogRefresh", "cancelSessionToolCatalogMaterialization", "failSessionToolCatalogRefresh", "invalidateSessionToolCatalogAppliedProof", "markSessionToolCatalogRecoveryRequired", "recordSessionToolCatalogPendingReceipt", "writeSessionToolCatalogDesired",
  "workerSessionSummaryRequest", "workerSessionSummaryCancel", "workerSessionSummaryBlock", "workerSessionSummaryComplete", "workerSessionSummaryFail", "workerSessionSummaryClaim",
  "putProjectCodeReceipt", "changeClientInspectorMemory", "upsertProviderModelUsage", "ensureFirstRunAssistantGreeting",
  "createSession", "upsertSession", "closeSession", "archiveSession", "pinSession",
  "reorderSessions", "renameSession", "setActiveChoicePrompt", "clearActiveChoicePrompt",
  "createWorkerSession", "setWorkerSessionArchived", "createProject", "updateProject", "createWorkspace",
  "bindSessionToWorkerSession", "bindSessionToProject", "setSessionKind", "createUserMessageDelivery",
  "upsertTimelineItemProjection", "markSessionMessagesRead", "updateMessageDelivery",
  "touchSessionProjectionDependency", "setRuntimeState", "createSessionContextReference", "updateSessionContextReference",
  "deleteSessionContextReference"
];

export const storeDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })]),
  ...Object.entries(productEventDomainOperations),
  ...Object.entries(clientImageUploadDomainOperations),
  ...Object.entries(messageDomainOperations),
  ...Object.entries(sessionAbilityDomainOperations),
  ...Object.entries(providerSessionLifecycleDomainOperations),
  ...Object.entries(providerEventDomainOperations),
  ...Object.entries(providerTerminalDomainOperations),
  ...Object.entries(sessionInteractionDomainOperations),
  ...Object.entries(coordinationDomainContract),
  ...Object.entries(projectWorkspaceDomainOperations),
  ...Object.entries(entityPresentationDomainOperations),
  ...Object.entries(memoryUserDomainOperations),
  ...Object.entries(knowledgeDomainBundleOperations),
  ...Object.entries(sessionApplicationDomainOperations),
  ...Object.entries(runtimeQueueDomainOperations),
  ...Object.entries(sessionLaunchPreparationDomainOperations),
  ...Object.entries(clientProjectionDomainOperations)
]));

export const storeDomainOperationInventory = Object.freeze({
  reads: Object.freeze(Object.values(storeDomainOperations).filter(operation => operation.kind === "read").map(operation => operation.method)),
  writes: Object.freeze(Object.values(storeDomainOperations).filter(operation => operation.kind === "write").map(operation => operation.method)),
  deferredOperationReasons: Object.freeze({
    // This method intentionally persists a rejection audit before throwing.
    // A generic outer transaction would erase that audit on rollback; a named
    // command must commit a structured refusal receipt before exposing it.
    updateWorkerSession: "Preserve rejected task-completion audit through an explicit refusal command."
  }),
  // Explicit core-method backlog, separate from repository delegates. Lifecycle,
  // configuration and subscription methods are local facade responsibilities;
  // migrations/index maintenance require their own bounded Worker commands.
  deferredCoreDomainMethods: Object.freeze([
    "assertAssignableAgent", "assertSessionAssociation", "claimDispatchingMessageDeliveryForProviderTurn",
    "clearSessionRuntimeReleaseReceipt", "finalizeConflictResolutionLaunch",
    "listArchivedSessionsPendingRuntimeRelease",
    "markSessionRuntimeReleased", "oldestStateChangeRevision",
    "readContextConversationPage", "readContextMessageChunk",
    "sessionAssociationIssues", "stateChangesAfter", "stateConsistencyIssues", "stateRevision"
  ]),
  forbiddenEntries: Object.freeze(["db", "database", "selectAll", "selectOne", "iterate",
    "runInTransaction", "afterCommit", "run", "all", "get", "exec", "prepare"]),
  // These are NOT a fallback. Each requires an explicit contract review and
  // any closure-based work must become a named database command before enabling.
  deferredRepositoryMethods: Object.freeze([...new Set(Object.values(storeRepositoryDelegateMap).flat())]
    .filter(method => !Object.hasOwn(storeDomainOperations, method)).sort())
});

export function requireStoreDomainOperation(method, expectedKind) {
  const operation = Object.hasOwn(storeDomainOperations, method) ? storeDomainOperations[method] : null;
  if (!operation || (expectedKind && operation.kind !== expectedKind)) {
    throw storeDomainError("STORE_OPERATION_UNSUPPORTED", "This operation is not declared in the asynchronous Store contract.", 400);
  }
  return operation;
}

export function storeDomainError(code, message, statusCode = 503, details = {}) {
  return Object.assign(new Error(message), { code, statusCode, ...details });
}

// Reject closures, class instances, accessors, shared memory and prototype tricks
// before postMessage. RPC is a data protocol, never executable-code transport.
export function validateStoreDomainArguments(args, maximumBytes = 1024 * 1024) {
  if (!Array.isArray(args)) throw storeDomainError("STORE_ARGUMENTS_INVALID", "Store arguments must be an array.", 400);
  let nodes = 0;
  let bytes = 0;
  const ancestors = new Set();
  function visit(value, depth) {
    if (++nodes > 50_000 || depth > 48) throw storeDomainError("STORE_ARGUMENTS_TOO_LARGE", "Store arguments exceed the structural limit.", 413);
    if (value == null || typeof value === "boolean") { bytes += 5; return; }
    if (typeof value === "number" && Number.isFinite(value)) { bytes += 24; return; }
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value, "utf8");
      if (bytes > maximumBytes) throw storeDomainError("STORE_ARGUMENTS_TOO_LARGE", "Store arguments exceed the byte limit.", 413);
      return;
    }
    if (typeof value !== "object" || ancestors.has(value)) throw storeDomainError("STORE_ARGUMENTS_INVALID", "Store arguments must contain acyclic data only.", 400);
    const prototype = Object.getPrototypeOf(value);
    if (!(Array.isArray(value) || prototype === Object.prototype || prototype === null)) {
      throw storeDomainError("STORE_ARGUMENTS_INVALID", "Store arguments cannot contain executable or shared objects.", 400);
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      if (Array.isArray(value) && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key) || !Object.hasOwn(descriptor, "value")) {
        throw storeDomainError("STORE_ARGUMENTS_INVALID", "Store arguments cannot contain accessors or reserved keys.", 400);
      }
      bytes += Buffer.byteLength(key, "utf8");
      visit(descriptor.value, depth + 1);
    }
    ancestors.delete(value);
  }
  visit(args, 0);
  if (bytes > maximumBytes) throw storeDomainError("STORE_ARGUMENTS_TOO_LARGE", "Store arguments exceed the byte limit.", 413);
}
