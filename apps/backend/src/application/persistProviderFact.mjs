const transientStoreErrors = new Set(["STORE_QUEUE_TIMEOUT", "STORE_QUEUE_FULL", "STORE_WORKER_UNAVAILABLE",
  "STORE_WORKER_STARTUP_TIMEOUT", "STORE_WORKER_STARTUP_FAILED", "STORE_WORKER_EXITED", "STORE_WORKER_FAILED"]);

export function isConversationEvent(type) {
  return ["turn.started", "user.message.accepted", "assistant.message.completed",
    "turn.completed", "turn.failed", "turn.cancelled"].includes(type);
}

// A worker can be in restart cooldown for a minute. Keep irreplaceable
// messages in their existing ordered queues across a bounded recovery window.
// Progress updates keep their original single retry.
async function retryLocal(operation, { critical, readOnly = false }) {
  const deadline = performance.now() + 5 * 60_000;
  for (let wait = 100; ; wait = Math.min(wait * 2, 10_000)) {
    try {
      return await operation();
    } catch (error) {
      const unavailableWorker = transientStoreErrors.has(error.code) && (critical || error.code === "STORE_QUEUE_TIMEOUT");
      const safe = error.storageBusy || (readOnly
        ? error.code === "STORE_READ_TIMEOUT" || unavailableWorker
        : error.code === "STORE_WRITE_NOT_COMMITTED" || (unavailableWorker && error.outcome === "not_submitted"));
      if (!safe || error.committed || error.outcome === "unknown" || error.retryable === false
        || (!critical && wait > 100) || performance.now() + wait > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}

// Only the local transaction may repeat. Never include a Provider call,
// post-commit publication or an undecided write in the retry.
export function persistProviderFact(write, { critical = false } = {}) {
  return retryLocal(write, { critical });
}

export function readProviderIngressContext(store, providerId, threadId, critical, completedTurnId = null) {
  const read = () => store.readProviderIngressContext(providerId, threadId, completedTurnId);
  if (critical && store.conversationPersistence) return store.conversationPersistence.run(read);
  return critical ? retryLocal(read, { critical, readOnly: true }) : read();
}
