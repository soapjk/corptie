// This fragment joins the central Store catalog and uses its single writer.
// Entries are domain operations, never SQL, transactions or callbacks.
const reads = [
  "readMessageInteractions", "prepareInteractionSubmission",
  "readClientCommandReceipt", "readReliableMessageIntent", "userMessageWithdrawalEligibility", "userMessageDeletionEligibility",
  "getSession", "getLogicalSession", "getLogicalSessionByLegacySessionId", "getWorkerSession", "getAgentTask",
  "getMessageDelivery", "getSessionItem", "getRunningAgentTaskForSession", "listUnsettledSessionTurns", "hasUnsettledSessionTurn"
];
const writes = [
  "saveMessageInteraction",
  "transitionClientInteraction", "claimClientCommandReceipt", "settleClientCommandReceipt", "initializeReliableMessageSchema", "pruneExpiredReliableMessageReceipts", "admitUserMessage",
  "stageActiveMessageAudits", "beginMessageDispatch", "recordMessageDispatchReceipt", "recordMessageDispatchFailure",
  "completeParentStopMessage", "cancelQueuedUserMessage",
  "withdrawUnreceivedUserMessage", "deleteUnreceivedUserMessage", "rerouteUnsentMessageDelivery", "clearItems"
];
export const messageDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
