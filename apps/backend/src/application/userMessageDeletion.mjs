// The domain command owns tombstones, content scrubbing and timeline removal
// together. Provider history and external resources never enter this transaction.
export async function userMessageDeletionEligibility(store, sessionId, messageId) {
  return store.userMessageDeletionEligibility(sessionId, messageId);
}

export async function deleteUnreceivedUserMessage(store, sessionId, messageId) {
  return store.deleteUnreceivedUserMessage(sessionId, messageId);
}
