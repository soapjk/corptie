export const memorySchedulerMethods = Object.freeze({
  getSession: "read", nextMemoryExtractionJob: "read", nextMemoryExtractionWakeAt: "read",
  countPendingMemoryExtractionJobs: "read", getMemoryExtractionProgress: "read",
  enqueueMemoryExtraction: "write", resumeBlockedMemoryExtractionJobs: "write",
  skipDeletedSessionExtractionJobs: "write",
  finishMemoryExtractionJob: "write", backfillMemorySourcePage: "write"
});
const reads = ["readOrdinaryRecallInputs", "readDispatchPreferences", "hasDispatchAuditWork", "readMemoryRecallAuditPage", "readSessionMemoryHitSnapshot", "readSessionMemoryHitPage", "readMemoryExecutionScope", "readMemoryExtractionWindow", "readMemoryExtractionCandidates",
  "readMemoryExtractionProgress", "readLegacyMemoryClassificationPage", "readMemoryRecallSnapshot",
  "readMemoryStartupRecall", "readMemoryEmbeddingSnapshot", "readMemoryToolContext", "readMemoryToolOperation",
  "readHubDiscovery", "readActiveMemoryTools", "readMemoryTopicSnapshot"];
const writes = ["stageStandaloneMemoryAudit", "settleStandaloneMemoryAudit", "projectDispatchAudit", "commitMemoryExtraction", "commitLegacyMemoryClassification", "commitMemoryRecall",
  "commitMemoryApplicablePreferences", "commitMemoryInjection", "commitMemorySelection", "commitMemoryEmbedding",
  "executeMemoryToolOperation", "searchMemoryHub", "proposeMemorySkill", "registerMemoryTool", "commitMemoryTopicProfile", "reserveMemoryTopicRequest"];
export const memoryDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })]),
  ...Object.entries(memorySchedulerMethods).map(([name, kind]) => {
    const method = `memoryScheduler${name[0].toUpperCase()}${name.slice(1)}`;
    return [method, Object.freeze({ method, kind })];
  })
]));
