// Eligibility is advisory. The command rechecks it in the same writer
// transaction as cancellation, so a concurrent dispatch claim cannot race it.
export async function userMessageWithdrawalEligibility(store, sessionId, messageId) {
  return store.userMessageWithdrawalEligibility(sessionId, messageId);
}

export async function withdrawUnreceivedUserMessage(store, sessionId, messageId) {
  return store.withdrawUnreceivedUserMessage(sessionId, messageId);
}
