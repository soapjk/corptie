// Actual SQLite dependencies cover all named commands. These families refine
// Session-scoped timelines and support Workers without dependency metadata.
const families = {
  sessionOwnership: ["getSessionOwnership", "listOwnedSessionChildren", "readOwnedSessionHierarchyPage"],
  runtime: ["getRuntimeState"],
  projects: ["getProject", "listProjects", "listClientProjectPage"],
  workerSessions: ["getWorkerSession", "listWorkerSessions", "listWorkerSessionsByProject"],
  checklist: ["readExecutionChecklistTool"],
  artifacts: ["getArtifact", "getArtifactVersion", "getArtifactAuthorizationRecords", "getArtifactReference", "searchArtifactDocuments"],
  timeline: ["getItems", "getItemsForTurn", "timelineWindow", "timelineHistoryPage", "timelineChanges", "storedTimelineSnapshot", "quickMessages"]
};
const readFamilies = new Map(Object.entries(families).flatMap(([family, names]) => names.map(name => [name, family])));
const writes = {
  createOwnedSession: ["sessionOwnership", "projects"],
  updateSessionOwnership: ["sessionOwnership", "projects"],
  patchOwnedSessionMetadata: ["sessionOwnership", "projects"],
  tombstoneOwnedSession: ["sessionOwnership", "projects", "allTimelines"],
  // User admission and receipt projection update session content and the active
  // instruction. Checklist selection can depend on that instruction.
  admitUserMessage: ["timeline", "checklist", "workerSessions", "artifacts"],
  recordMessageDispatchReceipt: ["timeline", "checklist", "workerSessions", "artifacts"],
  claimClientCommandReceipt: [], settleClientCommandReceipt: [], pruneExpiredReliableMessageReceipts: [],
  acknowledgeProviderOutbox: [], markProductEventPublished: [], markProductEventsPublished: [],
  quickMessageIndexChanged: ["allTimelines"],
  setRuntimeState: ["runtime"],
  markSessionMessagesRead: ["timeline"],
  upsertTimelineItemProjection: ["timeline", "checklist", "workerSessions", "artifacts"],
  projectLiveMessageStart: ["timeline", "checklist"], projectLiveMessageEnd: ["timeline", "checklist"],
  indexArtifactMetadata: ["artifacts"],
  drainArtifactIndex: ["artifacts"], drainArtifactIndexJobs: ["artifacts"]
};
const freshReads = new Set([
  // The background repair Worker can expire a batch outside the domain queues.
  "readCleanupReviewInputs", "readSessionCleanupCandidates", "readProjectAutomationPage", "readSessionCleanupBatch", "listSessionErasures", "pollAutomationNotifications", "channelMailboxShouldWake",
  "coordinationShadowCaptureAutomationOwner", "prepareStartupSessionInventory", "taskCoordinationValidateMailbox",
  // A shutdown decision must never be based on a cached idle snapshot.
  "readDataRootMigrationBlockers", "readBackendUpgradeBlockers",
  "getSessionOwnership", "readSessionToolInvocation", "readSessionToolBinding",
  // File reads bracket I/O with live grant checks. Never satisfy the second
  // authorization with the plan captured before revocation or a route change.
  "readArtifactMessageImage",
  // The work can become due without another SQL mutation.
  "readPendingCoordinationEffects", "executionChecklistContinuationPrepareEvent",
  "readStoreWriteReceipt", "readPlatformOperationReceipt", "readBenchmarkSearchReceipt",
  "requireProjectCodeStartupReceipt", "readProjectStartupReceiptByReference", "getProjectCodeReceipt", "getProjectCodeReceiptById",
  "readClientCommandReceipt", "readProviderIngressContext", "readProviderEventReceipt", "taskCoordinationReceipt",
  "coordinationReadDiagnostics", "childDeliveryAuthorizesCleanup", "authorizeWorktreeAutoFollow", "readGitArtifactPromotionReceipts",
  "readWorkerSessionDeletionAuthorization", "readProjectSessionStartupReceipt", "authorizeProjectSessionStartup", "readManagedSandboxReceipt",
  "readKnowledgeOperationReceipt", "readTurnTokenReport", "readClientDatabaseQueryMetrics", "readClientStateDiagnostics", "readClientReadinessSnapshots",
  "readMessageQueue", "readRuntimeQueueSnapshot", "readOrdinaryMessageScope", "readReliableMessageIntent", "readClientIntentKeys",
  "readSessionInterruptTarget", "hasRunningWorktreeSession", "readAutoFollowDraftId"
]);
export const queryFamily = method => readFamilies.get(method) ?? "composite";
export const requiresFreshRead = method => freshReads.has(method);
export const affectedFamilies = method => writes[method];

// Quick recommendations aggregate across sessions and intentionally omit an ID.
export function timelineReadSession(method, args) {
  if (queryFamily(method) !== "timeline" || method === "quickMessages") return null;
  const id = typeof args[0] === "string" ? args[0] : args[0]?.sessionId;
  return typeof id === "string" && id ? id : null;
}

export function timelineWriteSession(method, args) {
  switch (method) {
    case "admitUserMessage": case "recordMessageDispatchReceipt":
      return args[0]?.sessionId;
    case "markSessionMessagesRead": case "upsertTimelineItemProjection":
    case "projectLiveMessageStart": case "projectLiveMessageEnd":
      return args[0];
    default: return null;
  }
}
